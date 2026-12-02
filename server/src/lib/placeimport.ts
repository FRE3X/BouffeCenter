import { z } from 'zod';
import { q } from '../db.ts';
import { fail } from './http.ts';
import { ollamaConfigured, ollamaJson } from './ollama.ts';
import { FetchBlocked, decodeText, safeGet } from './safefetch.ts';
import { getSettings } from './settings.ts';
import { cleanTags, normalize } from './text.ts';

/**
 * Turns a pasted link (Google Maps, a restaurant's site, an Instagram or TikTok post) into
 * place candidates for a member to review. Nothing is saved here.
 *
 * Facts read from the link itself win over the model: coordinates in a Google Maps URL,
 * schema.org data (JSON-LD) on a restaurant site. Ollama, when configured, reads the rest of the
 * page to fill the name, category, tags and practical info, and finds several places in a
 * "top 5" post. Positions never come from the model: from the link, the page or Photon.
 */

export type Candidate = {
  name: string;
  address: string;
  city: string;
  lat: number | null;
  lng: number | null;
  location_source: 'link' | 'page' | 'geocode' | null;
  category_id: number | null;
  tags: string[];
  price_level: number | null;
  phone: string;
  website: string;
  instagram: string;
  hours: string;
  description: string;
  image_url: string | null;
  image_credit: string | null;
  source_url: string;
  duplicate: { id: number; slug: string; name: string } | null;
  /** Only when no position was found: nearby places that might be this one, never picked automatically. */
  alternatives: Alternative[];
};

/** A place Photon found that might be the candidate: the member confirms it, or describes where it is. */
export type Alternative = {
  name: string;
  address: string;
  city: string;
  lat: number;
  lng: number;
  duplicate: { id: number; slug: string; name: string } | null;
};

export type LinkKind = 'google' | 'instagram' | 'tiktok' | 'web' | 'text';
export type Analysis = { url: string; kind: LinkKind; candidates: Candidate[]; warnings: string[] };

type Facts = {
  name?: string;
  address?: string;
  city?: string;
  lat?: number;
  lng?: number;
  location_source?: 'link' | 'page';
  phone?: string;
  website?: string;
  instagram?: string;
  hours?: string;
  price_level?: number;
  cuisine?: string;
  image?: string;
};

type Page = {
  kind: LinkKind;
  url: URL;
  title: string;
  description: string;
  siteName: string;
  image: string | null;
  text: string;
  facts: Facts[];
};

// ---------------------------------------------------------------------------
// HTML helpers (no DOM parser on the server: regexes on a size-capped page are enough).

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', eacute: 'é', egrave: 'è', agrave: 'à', ccedil: 'ç', ocirc: 'ô', ecirc: 'ê', rsquo: '’', lsquo: '‘', laquo: '«', raquo: '»', hellip: '…', euro: '€' };

function decodeEntities(s: string) {
  return s.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

const clean = (s: string | undefined | null, max = 300) => decodeEntities(String(s ?? '')).replace(/\s+/g, ' ').trim().slice(0, max);

function metaTags(html: string) {
  const meta = new Map<string, string>();
  for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
    const key = tag.match(/\b(?:property|name|itemprop)\s*=\s*["']([^"']+)["']/i)?.[1]?.toLowerCase();
    const content = tag.match(/\bcontent\s*=\s*"([^"]*)"/i)?.[1] ?? tag.match(/\bcontent\s*=\s*'([^']*)'/i)?.[1];
    if (key && content !== undefined && !meta.has(key)) meta.set(key, decodeEntities(content));
  }
  return meta;
}

function visibleText(html: string, max = 5000) {
  return clean(
    html
      .replace(/<(script|style|noscript|svg|template|iframe)\b[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(br|p|div|li|h\d|tr|section|article)\b[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
    max,
  );
}

// ---------------------------------------------------------------------------
// schema.org (JSON-LD)

const PLACE_TYPES = /restaurant|foodestablishment|cafe|coffee|bakery|bar|pub|winery|brewery|distillery|icecream|fastfood|localbusiness|store|deli/i;
const DAYS: Record<string, string> = { mo: 'Lun', tu: 'Mar', we: 'Mer', th: 'Jeu', fr: 'Ven', sa: 'Sam', su: 'Dim', monday: 'Lun', tuesday: 'Mar', wednesday: 'Mer', thursday: 'Jeu', friday: 'Ven', saturday: 'Sam', sunday: 'Dim' };

const day = (d: string) => DAYS[d.toLowerCase().replace(/^https?:\/\/schema\.org\//, '')] ?? d;
const time = (t: string) => t.replace(/^(\d{1,2}):(\d{2})(:\d{2})?$/, (_, h: string, m: string) => `${Number(h)}h${m === '00' ? '' : m}`);

function hoursText(node: Record<string, unknown>): string | undefined {
  const lines: string[] = [];
  const oh = node.openingHours;
  for (const entry of Array.isArray(oh) ? oh : oh ? [oh] : []) {
    // "Mo-Fr 12:00-14:30" → "Lun–Ven 12h–14h30"
    lines.push(
      String(entry)
        .replace(/\b(Mo|Tu|We|Th|Fr|Sa|Su)\b/g, (d) => day(d))
        .replace(/(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})/g, (_, a: string, b: string) => `${time(a)}–${time(b)}`)
        .replace(/(\p{L}{3})-(\p{L}{3})/gu, '$1–$2'),
    );
  }
  const spec = node.openingHoursSpecification;
  for (const s of (Array.isArray(spec) ? spec : spec ? [spec] : []) as Record<string, unknown>[]) {
    const days = (Array.isArray(s.dayOfWeek) ? s.dayOfWeek : [s.dayOfWeek]).filter(Boolean).map((d) => day(String(d)));
    if (s.opens && s.closes) lines.push(`${days.join(', ')} ${time(String(s.opens))}–${time(String(s.closes))}`);
  }
  return lines.length ? lines.join('\n').slice(0, 1000) : undefined;
}

function priceLevel(range: unknown): number | undefined {
  const s = String(range ?? '');
  const symbols = s.match(/[€$£]/g)?.length ?? 0;
  if (symbols >= 1 && symbols <= 4 && !/\d/.test(s)) return symbols;
  const max = Math.max(...(s.match(/\d+/g)?.map(Number) ?? [0]));
  if (!max) return undefined;
  return max <= 15 ? 1 : max <= 35 ? 2 : max <= 60 ? 3 : 4;
}

function firstString(v: unknown): string | undefined {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return firstString(v[0]);
  if (v && typeof v === 'object') return firstString((v as Record<string, unknown>).url ?? (v as Record<string, unknown>)['@id']);
  return undefined;
}

function instagramHandle(url: string | undefined): string | undefined {
  const m = url?.match(/instagram\.com\/([A-Za-z0-9._]{2,30})\/?(?:[?#]|$)/i);
  return m && !['p', 'reel', 'reels', 'explore', 'stories', 'tv', 'accounts'].includes(m[1].toLowerCase()) ? m[1] : undefined;
}

function jsonLdFacts(html: string): Facts[] {
  const nodes: Record<string, unknown>[] = [];
  const walk = (v: unknown) => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== 'object') return;
    const o = v as Record<string, unknown>;
    if (o['@graph']) walk(o['@graph']);
    const type = [o['@type']].flat().join(' ');
    if (PLACE_TYPES.test(type) && o.name) nodes.push(o);
  };
  for (const [, body] of html.matchAll(/<script[^>]+type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      walk(JSON.parse(body.trim()));
    } catch {}
  }
  return nodes.slice(0, 10).map((n) => {
    const addr = (Array.isArray(n.address) ? n.address[0] : n.address) as Record<string, unknown> | string | undefined;
    const geo = n.geo as Record<string, unknown> | undefined;
    const lat = Number(geo?.latitude);
    const lng = Number(geo?.longitude);
    const sameAs = [n.sameAs].flat().map(String);
    const hasGeo = Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
    return {
      name: clean(String(n.name), 120),
      address: typeof addr === 'string' ? clean(addr) : clean([addr?.streetAddress].flat().join(' ')),
      city: typeof addr === 'object' ? clean(String(addr?.addressLocality ?? ''), 120) : undefined,
      ...(hasGeo ? { lat, lng, location_source: 'page' as const } : {}),
      phone: clean(String(n.telephone ?? ''), 40) || undefined,
      website: firstString(n.url),
      instagram: sameAs.map(instagramHandle).find(Boolean),
      hours: hoursText(n),
      price_level: priceLevel(n.priceRange),
      cuisine: clean([n.servesCuisine].flat().filter(Boolean).join(', '), 120) || undefined,
      image: firstString(n.image),
    };
  });
}

// ---------------------------------------------------------------------------
// Google Maps links: everything useful is in the (unshortened) URL; the page itself is a JS app.

const isGoogleMaps = (u: URL) => /(^|\.)google\.[a-z.]+$/.test(u.hostname) && (u.pathname.startsWith('/maps') || u.searchParams.has('cid'));
const isGoogleShort = (u: URL) => u.hostname === 'maps.app.goo.gl' || u.hostname === 'goo.gl' || u.hostname === 'g.co';

function googleFacts(u: URL): Facts {
  // Consent interstitial: the real URL is in `continue`.
  if (u.hostname.startsWith('consent.') && u.searchParams.get('continue')) {
    try {
      u = new URL(u.searchParams.get('continue')!);
    } catch {}
  }
  const path = decodeURIComponent(u.pathname.replace(/\+/g, ' '));
  const facts: Facts = {};
  // !3d<lat>!4d<lng> is the place's pin; @lat,lng only the view centre.
  const pin = u.href.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/);
  const view = path.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
  const qParam = u.searchParams.get('q') ?? u.searchParams.get('query') ?? '';
  const qCoords = qParam.match(/^\s*(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)\s*$/);
  const coords = pin ?? qCoords ?? view;
  if (coords) Object.assign(facts, { lat: Number(coords[1]), lng: Number(coords[2]), location_source: 'link' });

  const label = path.match(/\/maps\/(?:place|search)\/([^/@]+)/)?.[1] ?? (qCoords ? '' : qParam);
  if (label) {
    // "Le Comptoir, 9 Carrefour de l'Odéon, 75006 Paris" → name + address + city
    const [name, ...rest] = label.split(',').map((s) => s.trim()).filter(Boolean);
    facts.name = clean(name, 120);
    if (rest.length) {
      const last = rest[rest.length - 1];
      const city = last.replace(/^\d{4,5}\s*/, '').trim();
      facts.city = clean(city, 120);
      facts.address = clean(rest.slice(0, -1).join(', '), 300);
    }
  }
  return facts;
}

// ---------------------------------------------------------------------------

function kindOf(u: URL): LinkKind {
  if (isGoogleMaps(u) || isGoogleShort(u)) return 'google';
  if (/(^|\.)instagram\.com$/.test(u.hostname) || u.hostname === 'instagr.am') return 'instagram';
  if (/(^|\.)tiktok\.com$/.test(u.hostname)) return 'tiktok';
  return 'web';
}

async function tiktokOembed(u: URL): Promise<{ title: string; author: string; image: string | null }> {
  const res = await safeGet(`https://www.tiktok.com/oembed?url=${encodeURIComponent(u.href)}`, { maxBytes: 200_000, accept: 'application/json' });
  if (res.status !== 200) throw new FetchBlocked('TikTok n’a pas renvoyé la vidéo (privée ou supprimée ?)');
  const data = JSON.parse(res.body.toString('utf8')) as { title?: string; author_name?: string; thumbnail_url?: string };
  return { title: clean(data.title, 2000), author: clean(data.author_name, 100), image: data.thumbnail_url ?? null };
}

async function readPage(input: string): Promise<Page> {
  const first = new URL(input);
  const kind = kindOf(first);

  if (kind === 'google') {
    const res = await safeGet(first, { maxBytes: 300_000, stopAt: (u) => isGoogleMaps(u) || u.hostname.startsWith('consent.') });
    const facts = googleFacts(res.url);
    if (!facts.name && facts.lat === undefined) throw new FetchBlocked('Ce lien Google Maps ne contient ni nom ni position : ouvrez le lieu puis « Partager »');
    return { kind, url: res.url, title: facts.name ?? '', description: '', siteName: 'Google Maps', image: null, text: '', facts: [facts] };
  }

  if (kind === 'tiktok') {
    let canonical = first;
    if (first.hostname.startsWith('vm.') || first.hostname.startsWith('vt.')) {
      canonical = (await safeGet(first, { maxBytes: 100_000, stopAt: (u) => u.pathname.includes('/video/') })).url;
    }
    const o = await tiktokOembed(canonical);
    return { kind, url: canonical, title: o.author, description: o.title, siteName: 'TikTok', image: o.image, text: '', facts: [] };
  }

  const res = await safeGet(first, { maxBytes: 1_500_000 });
  if (res.status === 404 || res.status === 410) throw new FetchBlocked('Page introuvable (404)');
  if (res.status === 401 || res.status === 403 || res.status === 429) throw new FetchBlocked('Le site refuse la lecture automatique de cette page');
  if (res.status >= 400) throw new FetchBlocked(`Le site a répondu une erreur (${res.status})`);
  if (!/html|xml/i.test(res.contentType)) throw new FetchBlocked('Ce lien n’est pas une page web');
  const html = decodeText(res);
  const meta = metaTags(html);
  const title = clean(meta.get('og:title') ?? html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1], 300);
  const description = clean(meta.get('og:description') ?? meta.get('description'), 2000);
  const facts = jsonLdFacts(html);

  // Position in meta tags (place:location:*, geo.position, ICBM) or an embedded Google Maps link.
  const metaLat = Number(meta.get('place:location:latitude') ?? meta.get('og:latitude') ?? meta.get('geo.position')?.split(/[;,]/)[0] ?? meta.get('icbm')?.split(',')[0]);
  const metaLng = Number(meta.get('place:location:longitude') ?? meta.get('og:longitude') ?? meta.get('geo.position')?.split(/[;,]/)[1] ?? meta.get('icbm')?.split(',')[1]);
  if (facts.length <= 1) {
    let point: Facts | undefined;
    if (Number.isFinite(metaLat) && Number.isFinite(metaLng) && (metaLat || metaLng)) point = { lat: metaLat, lng: metaLng, location_source: 'page' };
    else {
      const embed = html.match(/https?:\/\/(?:www\.)?google\.[a-z.]+\/maps[^"'\s<>]*/i)?.[0];
      if (embed) {
        try {
          const g = googleFacts(new URL(decodeEntities(embed)));
          if (g.lat !== undefined) point = { lat: g.lat, lng: g.lng, location_source: 'page' };
        } catch {}
      }
    }
    if (point) {
      if (facts[0] && facts[0].lat === undefined) Object.assign(facts[0], point);
      else if (!facts.length) facts.push(point);
    }
  }
  const pageInstagram = kind === 'web' ? [...html.matchAll(/href\s*=\s*["'](https?:\/\/(?:www\.)?instagram\.com\/[^"']+)["']/gi)].map((m) => instagramHandle(m[1])).find(Boolean) : undefined;
  const pagePhone = html.match(/href\s*=\s*["']tel:([+\d\s().-]{6,25})["']/i)?.[1]?.trim();
  // A guide or a magazine links to its own accounts and lists the place deep in its tree:
  // page-level links only describe the place on what looks like its own site (a short path).
  const ownSite = res.url.pathname.split('/').filter(Boolean).length <= 1;
  for (const f of facts) {
    if (f.website && !ownSite && URL.parse(f.website, res.url)?.hostname === res.url.hostname) f.website = undefined;
  }
  if (kind === 'web' && facts.length === 1 && ownSite) {
    facts[0].instagram ??= pageInstagram;
    facts[0].phone ??= pagePhone;
    facts[0].website ??= `${res.url.origin}/`;
  }

  const image = meta.get('og:image') ?? meta.get('twitter:image') ?? facts.find((f) => f.image)?.image ?? null;
  return {
    kind,
    url: res.url,
    title,
    description,
    siteName: clean(meta.get('og:site_name'), 80),
    image: image ? new URL(image, res.url).href : null,
    text: kind === 'web' ? visibleText(html) : '',
    facts,
  };
}

// ---------------------------------------------------------------------------
// Ollama

const modelPlace = z.object({
  name: z.string().trim().max(120).catch(''),
  address: z.string().trim().max(300).catch(''),
  city: z.string().trim().max(120).catch(''),
  category: z.string().trim().max(80).catch(''),
  tags: z.array(z.string().trim().max(40)).catch([]),
  price_level: z.number().int().min(0).max(4).catch(0),
  phone: z.string().trim().max(40).catch(''),
  website: z.string().trim().max(300).catch(''),
  instagram: z.string().trim().max(60).catch(''),
  hours: z.string().trim().max(1000).catch(''),
  description: z.string().trim().max(500).catch(''),
});
type ModelPlace = z.infer<typeof modelPlace>;

const vocabulary = () => ({
  categories: q.all<{ id: number; name: string }>("SELECT id, name FROM categories WHERE applies_to != 'recipes' ORDER BY sort, name"),
  tags: q
    .all<{ value: string }>('SELECT value FROM places, json_each(places.tags) GROUP BY value ORDER BY count(*) DESC, value LIMIT 50')
    .map((t) => t.value),
});

async function askModel(page: Page, note: string, vocab: ReturnType<typeof vocabulary>): Promise<ModelPlace[]> {
  const str = { type: 'string' };
  const schema = {
    type: 'object',
    properties: {
      places: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name: str,
            address: str,
            city: str,
            category: vocab.categories.length ? { type: 'string', enum: [...vocab.categories.map((c) => c.name), ''] } : str,
            tags: { type: 'array', items: str },
            price_level: { type: 'integer', minimum: 0, maximum: 4 },
            phone: str,
            website: str,
            instagram: str,
            hours: str,
            description: str,
          },
          required: ['name', 'address', 'city', 'category', 'tags', 'price_level', 'description'],
        },
      },
    },
    required: ['places'],
  };
  const system = [
    'Tu extrais des adresses (restaurants, bistrots, bars, cafés, boulangeries, pâtisseries, caves, épiceries fines…) du contenu d\'une page web, d\'un post, ou d\'une saisie libre où un membre a tapé un nom et/ou une adresse dans le désordre.',
    'Réponds uniquement avec un objet JSON conforme au schéma, en français.',
    'N\'invente jamais : chaîne vide (ou 0) quand l\'information n\'est pas dans le contenu.',
    'places : un élément par lieu précis mentionné. En général un seul ; plusieurs pour un article ou un post « top 5 ». Liste vide si aucun lieu précis.',
    'Une saisie libre peut être une phrase (« tu peux ajouter la fleur de sel à Colombes ? ») : name est alors le lieu (« La Fleur de sel »), city la ville (« Colombes »). Une ville, un quartier ou une rue n\'est jamais un name.',
    'name : le nom du lieu seul, sans ville ni slogan. address : numéro et rue. city : la ville seule (« Paris », sans arrondissement).',
    vocab.categories.length ? `category : la plus proche parmi : ${vocab.categories.map((c) => c.name).join(', ')} (chaîne vide si aucune ne convient).` : '',
    `tags : 0 à 5 mots-clés courts en minuscules sans « # » (cuisine, spécialité, ambiance)${vocab.tags.length ? `, de préférence parmi : ${vocab.tags.join(', ')}` : ''}.`,
    'price_level : 1 (moins de 15 € par personne), 2 (15–35 €), 3 (35–60 €), 4 (plus de 60 €), 0 si inconnu.',
    'phone, website (site officiel du lieu), instagram (compte du lieu lui-même sans @, jamais celui de l\'auteur du post), hours (horaires en français, court, ex. « Mar–Sam 12h–14h30, 19h–22h30 »).',
    'description : une phrase de ta plume (ne recopie pas le texte), 25 mots au plus, qui dit ce qu\'on y mange ou boit.',
    'Si une note du membre est fournie, elle prime sur le contenu de la page.',
  ]
    .filter(Boolean)
    .join('\n');
  const user = page.kind === 'text' ? `Saisie du membre : ${page.text}` : [
    `Lien : ${page.url.href}`,
    `Source : ${page.siteName || page.url.hostname}`,
    note ? `Note du membre : ${note}` : '',
    page.facts.length ? `Données structurées (fiables) : ${JSON.stringify(page.facts.map(({ image: _, ...f }) => f))}` : '',
    page.title ? `Titre : ${page.title}` : '',
    page.description ? `Description : ${page.description}` : '',
    page.text ? `Texte de la page :\n${page.text}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  const raw = await ollamaJson(system, user, schema, { temperature: 0.2 });
  const list = (raw as { places?: unknown[] })?.places;
  return (Array.isArray(list) ? list : [])
    .slice(0, 10)
    .map((p) => modelPlace.parse(p ?? {}))
    .filter((p) => p.name);
}

// ---------------------------------------------------------------------------
// Positions (Photon, OpenStreetMap) and duplicates

const PHOTON = 'https://photon.komoot.io';
const FOOD_TAGS = ['amenity:restaurant', 'amenity:fast_food', 'amenity:cafe', 'amenity:bar', 'amenity:pub', 'amenity:ice_cream', 'shop:bakery', 'shop:pastry', 'shop:deli', 'shop:cheese', 'shop:wine', 'shop:chocolate'];

type PhotonFeature = { geometry: { coordinates: [number, number] }; properties: Record<string, string | undefined> };

async function photon(path: string): Promise<PhotonFeature[]> {
  return (await photonOrNull(path)) ?? [];
}

// Photon is a free public service that blocks greedy clients: two requests at a time, at most.
let inFlight = 0;
const waiting: (() => void)[] = [];

/** null when Photon did not answer (slow, down), as opposed to answering with nothing. */
async function photonOrNull(path: string): Promise<PhotonFeature[] | null> {
  if (inFlight >= 2) await new Promise<void>((go) => waiting.push(go));
  inFlight++;
  try {
    return await photonFetch(path);
  } finally {
    inFlight--;
    waiting.shift()?.();
  }
}

async function photonFetch(path: string): Promise<PhotonFeature[] | null> {
  try {
    const res = await fetch(`${PHOTON}${path}`, { headers: { 'User-Agent': 'bouffe-center/1.0 (self-hosted)' }, signal: AbortSignal.timeout(12_000) });
    if (!res.ok) return null;
    return ((await res.json()) as { features?: PhotonFeature[] }).features ?? [];
  } catch {
    return null;
  }
}

/** Ranks places near the map's default view first, so "Brasserie Dhab" finds the one in town. */
function bias(): string {
  const view = getSettings().map_default_view;
  return view ? `&lat=${view.lat}&lon=${view.lng}&zoom=${Math.min(14, Math.max(10, Math.round(view.zoom)))}` : '';
}

function searchPath(text: string, opts: { food: boolean; limit: number; bbox?: number[]; lang?: string }) {
  const tags = opts.food ? FOOD_TAGS.map((x) => `&osm_tag=${x}`).join('') : '';
  const box = opts.bbox ? `&bbox=${opts.bbox.join(',')}` : '';
  return `/api/?q=${encodeURIComponent(text)}&lang=${opts.lang ?? 'fr'}&limit=${opts.limit}${tags}${box}${bias()}`;
}

function search(text: string, opts: { food: boolean; limit: number; bbox?: number[] }): Promise<PhotonFeature[]> {
  return photon(searchPath(text, opts));
}

const towns = new Map<string, { at: number; town: Town | null }>();

/** The town itself, spelled as OpenStreetMap does ("Collombes" → Colombes), with its bounding box. Cached a day. */
async function findCity(city: string): Promise<Town | null> {
  const key = normalize(city);
  const known = towns.get(key);
  if (known && Date.now() - known.at < 86_400_000) return known.town;
  // Native names: "London" and "Barcelona", as an address from abroad spells them.
  const hits = await photonOrNull(`/api/?q=${encodeURIComponent(city)}&lang=default&limit=3&osm_tag=place${bias()}`);
  const hit = hits?.find((h) => ['city', 'town', 'village', 'suburb'].includes(h.properties.osm_value ?? '') && h.properties.name && townName(h.properties.name, city));
  const extent = (hit?.properties as { extent?: number[] } | undefined)?.extent;
  // Photon's extent is [west, north, east, south]; bbox wants west, south, east, north.
  const town = hit && extent?.length === 4 ? { name: hit.properties.name!, bbox: [extent[0], extent[3], extent[2], extent[1]] } : null;
  if (hits) towns.set(key, { at: Date.now(), town });
  if (towns.size > 2000) towns.delete(towns.keys().next().value!);
  return town;
}

/** "Collombes" is Colombes and "Saint-Ouen" Saint-Ouen-sur-Seine, but "Ouen" is not Rouen, nor "Saint-Denis Colombes" Colombes. */
function townName(official: string, typed: string) {
  const [x, y] = [official, typed].map((t) => normalize(t).replace(/[^a-z0-9]+/g, ' ').trim());
  if (x === y || (y.length >= 5 && x.startsWith(`${y} `))) return true;
  return distance(x, y) <= (y.length >= 7 ? 2 : y.length >= 5 ? 1 : 0);
}

const featureAddress = (p: Record<string, string | undefined>) => ({
  // A street hit is named after the street itself.
  address: p.type === 'street' && p.name ? p.name : [p.housenumber, p.street].filter(Boolean).join(' '),
  city: p.city ?? p.town ?? p.village ?? '',
});

/** Edit distance, for a city typed with a slip ("Collombes" for Colombes). */
function distance(a: string, b: string) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length];
}

export function sameCity(a: string, b: string) {
  const [x, y] = [normalize(a), normalize(b)];
  return x === y || x.includes(y) || y.includes(x) || distance(x, y) <= (Math.min(x.length, y.length) > 6 ? 2 : 1);
}

/** Without a street or a city to anchor it, a name alone matches places anywhere: only trust a hit in the right city. */
function inCity(hit: PhotonFeature, city: string) {
  const found = featureAddress(hit.properties).city;
  return !city || !found || sameCity(found, city);
}

/** A shop, restaurant or venue, not a town, hamlet, district or road that happens to share the name. */
const AREA_TYPES = new Set(['city', 'locality', 'district', 'county', 'state', 'country', 'street', 'other']);
const AREA_KEYS = new Set(['place', 'boundary', 'highway', 'landuse', 'natural', 'waterway', 'railway']);
const isVenue = (hit: PhotonFeature) => !AREA_TYPES.has(hit.properties.type ?? '') && !AREA_KEYS.has(hit.properties.osm_key ?? '');

function place(c: Candidate, hit: PhotonFeature) {
  const found = featureAddress(hit.properties);
  [c.lng, c.lat] = hit.geometry.coordinates;
  c.location_source = 'geocode';
  if (!c.address) c.address = found.address;
  if (!c.city) c.city = found.city;
}

type Town = { name: string; bbox: number[]; words?: number };

/** The town a free text ends with ("…, Collombes", "rue Saint-Denis Colombes", "près de Bellecour Lyon"). */
async function townIn(text: string): Promise<Town | null> {
  const tail = normalize(text).split(/[^a-z0-9]+/).filter((w) => w && !/^\d/.test(w));
  // "rue Saint-Denis" is a street, not the town of Saint-Denis.
  const STREET = /^(rue|avenue|av|bd|boulevard|place|quai|cours|chemin|allee|impasse|route|passage|square|villa)$/;
  const sizes = [3, 2, 1].filter((n) => tail.length >= n && !STREET.test(tail[tail.length - n - 1] ?? '') && !STREET.test(tail[tail.length - n]));
  const found = await Promise.all(sizes.map((n) => findCity(tail.slice(-n).join(' '))));
  // The longest match: "Saint-Ouen" rather than "Ouen".
  const i = found.findIndex(Boolean);
  return i < 0 ? null : { ...found[i]!, words: sizes[i] };
}

const inBox = (hit: PhotonFeature, box: number[]) => {
  const [lng, lat] = hit.geometry.coordinates;
  return lng >= box[0] && lat >= box[1] && lng <= box[2] && lat <= box[3];
};

const named = (h: PhotonFeature, name: string) => isVenue(h) && Boolean(h.properties.name) && similarNames(h.properties.name!, name);

/** A place to eat with this name inside the town, wherever Photon ranks it nationally. */
async function inTown(name: string, town: Town): Promise<PhotonFeature | undefined> {
  const [food, any] = await Promise.all([true, false].map((food) => search(name, { food, limit: 5, bbox: town.bbox })));
  return [...food, ...any].find((h) => named(h, name));
}

async function geocode(c: Candidate): Promise<void> {
  // A typed "La Fleur de sel, Collombes" has its town in the name until the member fixes it.
  const where = [c.address, c.city].filter(Boolean).join(' ');
  // The town and a nationwide search at once: Photon can take seconds per request.
  const [town, nationwide] = await Promise.all([
    c.city ? findCity(c.city) : townIn(c.name),
    search(`${c.name} ${where}`.trim(), { food: true, limit: 5 }),
  ]);
  if (town?.words) {
    // "La Fleur de sel, Collombes" → "La Fleur de sel", in Colombes.
    const tokens = [...c.name.matchAll(/[\p{L}\p{N}]+/gu)].filter((t) => !/^\d/.test(t[0]));
    const rest = c.name.slice(0, tokens[tokens.length - town.words]?.index ?? 0).replace(/[\s,;:–-]+$/u, '').replace(/\s+(à|a|in|sur)$/iu, '');
    if (rest.length >= 2) c.name = rest;
  }
  const here = (h: PhotonFeature) => (town ? inBox(h, town.bbox) : inCity(h, c.city));
  // A food search returns places to eat nearby, not necessarily this one: its name must match.
  let hit = nationwide.find((h) => named(h, c.name) && here(h));
  if (!hit && town) {
    c.city = town.name;
    hit = await inTown(c.name, town);
  }
  if (!hit && c.address) hit = (await search([c.address, c.city].join(' '), { food: false, limit: 5, bbox: town?.bbox })).find((h) => here(h) && isAddressOf(h, c.address));
  if (hit) place(c, hit);
}

/** Places whose name looks like the candidate's (a typo, a missing word), for the member to pick from. */
async function suggest(c: Candidate, text = [c.name, c.city].filter(Boolean).join(' ')): Promise<Alternative[]> {
  const town = c.city ? await findCity(c.city) : await townIn(text);
  // Places to eat only: "Enzo fleurs" is no answer to "La Fleur de sel".
  const [inside, nationwide] = await Promise.all([
    town ? search(c.name, { food: true, limit: 8, bbox: town.bbox }) : Promise.resolve([]),
    search(text, { food: true, limit: 8 }),
  ]);
  const seen = new Set<string>();
  const out: Alternative[] = [];
  for (const hit of [...inside, ...nationwide]) {
    const name = hit.properties.name;
    if (!name || !FOOD_TAGS.includes(`${hit.properties.osm_key}:${hit.properties.osm_value}`) || !closeNames(name, c.name) || !(town ? inBox(hit, town.bbox) : inCity(hit, c.city))) continue;
    const [lng, lat] = hit.geometry.coordinates;
    const id = `${normalize(name)}|${lat.toFixed(3)}|${lng.toFixed(3)}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const alt = { name: name.slice(0, 120), ...featureAddress(hit.properties), lat, lng, duplicate: null };
    out.push({ ...alt, duplicate: findDuplicate({ ...c, ...alt, website: '' }) });
    if (out.length === 3) break;
  }
  return out;
}

/**
 * The member's answer to "where is it?" ("Lyon 3e", "rue Mercière Lyon", "Colombes"):
 * the place by name in the town the answer names, else around the answer; then the street itself
 * when the answer is an address. A town alone never places it.
 */
export async function locate(name: string, hint: string, city = '') {
  const c = blank(name);
  c.city = city;
  const text = `${name} ${hint} ${city}`.trim();
  const [town, food, any, streets] = await Promise.all([
    // The town the answer names, else the one already known for this place ("rue Saint-Denis" in Colombes).
    townIn(hint).then((t) => t ?? (city ? findCity(city) : null)),
    search(text, { food: true, limit: 5 }),
    search(text, { food: false, limit: 5 }),
    search(hint, { food: false, limit: 5 }),
  ]);
  // No town recognised: the words of the answer must still name the hit's town.
  const here = (h: PhotonFeature) => (town ? inBox(h, town.bbox) : fits(h, text));
  // A street or a house number places it well enough; a whole city or district does not.
  const isAddress = (h: PhotonFeature) => isAddressOf(h, hint);
  let hit = [...food, ...any].find((h) => named(h, name) && here(h));
  if (!hit && town) {
    const [byName, inside] = await Promise.all([inTown(name, town), search(hint, { food: false, limit: 5, bbox: town.bbox })]);
    hit = byName ?? inside.find(isAddress);
  }
  hit ??= streets.find((h) => isAddress(h) && here(h));
  if (hit) {
    if (!isVenue(hit)) Object.assign(c, addressOf(hit, hint));
    place(c, hit);
  }
  if (town && !c.city) c.city = town.name;
  if (c.lat === null) c.alternatives = await suggest(c, text);
  c.duplicate = c.lat === null ? null : findDuplicate(c);
  const { lat, lng, address, city: foundCity, location_source, duplicate, alternatives } = c;
  return { lat, lng, address, city: foundCity, location_source, duplicate, alternatives };
}

async function reverse(c: Candidate): Promise<void> {
  const [hit] = await photon(`/reverse?lat=${c.lat}&lon=${c.lng}&lang=fr&limit=1`);
  if (!hit) return;
  const found = featureAddress(hit.properties);
  if (!c.address) c.address = found.address;
  if (!c.city) c.city = found.city;
}

const STOP = new Set(['le', 'la', 'les', 'l', 'de', 'du', 'des', 'd', 'chez', 'au', 'aux', 'et', 'the', 'restaurant', 'bar', 'cafe', 'bistrot', 'brasserie', 'paris']);
const words = (s: string) => new Set(normalize(s).split(/[^a-z0-9]+/).filter((w) => w && !STOP.has(w)));

/** Looser than similarNames: one shared word, or one starting like another ("dhab" / "dhaba"), is enough. */
function closeNames(a: string, b: string) {
  if (similarNames(a, b)) return true;
  const wb = [...words(b)].filter((w) => w.length >= 4);
  return [...words(a)].some((w) => w.length >= 4 && wb.some((x) => x.startsWith(w.slice(0, 4)) || w.startsWith(x.slice(0, 4))));
}

export function similarNames(a: string, b: string) {
  const wa = words(a);
  const wb = words(b);
  if (!wa.size || !wb.size) return normalize(a) === normalize(b);
  const shared = [...wa].filter((w) => wb.has(w)).length;
  return shared / Math.min(wa.size, wb.size) >= 0.6;
}

function findDuplicate(c: Candidate): Candidate['duplicate'] {
  const rows =
    c.lat !== null && c.lng !== null
      ? q.all<{ id: number; slug: string; name: string }>(
          'SELECT id, slug, name FROM places WHERE lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?',
          [c.lat - 0.0015, c.lat + 0.0015, c.lng - 0.0022, c.lng + 0.0022],
        )
      : q.all<{ id: number; slug: string; name: string }>('SELECT id, slug, name FROM places WHERE lower(city) = lower(?)', [c.city]);
  const byName = rows.find((r) => similarNames(r.name, c.name));
  if (byName) return byName;
  const site = c.website.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/+$/, '').toLowerCase();
  if (site.length > 4) {
    const bySite = q.get<{ id: number; slug: string; name: string }>(
      "SELECT id, slug, name FROM places WHERE lower(rtrim(replace(replace(replace(website, 'https://', ''), 'http://', ''), 'www.', ''), '/')) = ?",
      [site],
    );
    if (bySite) return bySite;
  }
  return null;
}

// ---------------------------------------------------------------------------

const hostLabel = (u: URL) => u.hostname.replace(/^www\./, '');

function website(value: string | undefined, page: Page): string {
  if (!value) return '';
  try {
    const u = new URL(value, page.url);
    // A social post is not the place's website.
    if (/instagram|tiktok|facebook|google\.|goo\.gl/.test(u.hostname)) return '';
    return u.protocol.startsWith('http') ? u.href.slice(0, 300) : '';
  } catch {
    return '';
  }
}

function merge(page: Page, fact: Facts | undefined, model: ModelPlace | undefined, vocab: ReturnType<typeof vocabulary>): Candidate {
  const wanted = model?.category ? normalize(model.category) : '';
  const category = wanted ? vocab.categories.find((cat) => normalize(cat.name) === wanted) : undefined;
  const tags = cleanTags([...(model?.tags ?? []).map((t) => t.replace(/^#/, ''))]).slice(0, 6);
  const image = fact?.image ? new URL(fact.image, page.url).href : page.image;
  return {
    name: (fact?.name || model?.name || '').slice(0, 120),
    address: fact?.address || model?.address || '',
    city: fact?.city || model?.city || '',
    lat: fact?.lat ?? null,
    lng: fact?.lng ?? null,
    location_source: fact?.location_source ?? null,
    category_id: category?.id ?? null,
    tags,
    price_level: fact?.price_level ?? (model?.price_level || null),
    phone: fact?.phone || model?.phone || '',
    website: website(fact?.website || model?.website, page),
    instagram: (fact?.instagram || model?.instagram || '').replace(/^@/, '').slice(0, 100),
    hours: fact?.hours || model?.hours || '',
    description: model?.description ?? '',
    image_url: image && /^https?:/.test(image) ? image : null,
    image_credit: image ? page.siteName || hostLabel(page.url) : null,
    source_url: page.url.href,
    duplicate: null,
    alternatives: [],
  };
}

function blank(name: string): Candidate {
  return {
    name: name.slice(0, 120),
    address: '',
    city: '',
    lat: null,
    lng: null,
    location_source: null,
    category_id: null,
    tags: [],
    price_level: null,
    phone: '',
    website: '',
    instagram: '',
    hours: '',
    description: '',
    image_url: null,
    image_credit: null,
    source_url: '',
    duplicate: null,
    alternatives: [],
  };
}

export async function analyzeLink(url: string, note: string): Promise<Analysis> {
  const warnings: string[] = [];
  let page: Page;
  try {
    page = await readPage(url);
  } catch (e) {
    if (e instanceof FetchBlocked) fail(422, e.message);
    throw e;
  }

  const vocab = vocabulary();
  let models: ModelPlace[] = [];
  if (ollamaConfigured()) {
    models = await askModel(page, note, vocab);
  } else if (!page.facts.some((f) => f.name)) {
    fail(422, 'Sans Ollama, seuls les liens Google Maps et les pages avec des données structurées sont lisibles : configurez Ollama dans Paramètres');
  } else {
    warnings.push('Ollama n’est pas configuré : catégorie, tags et description restent à compléter');
  }

  // Pair each structured fact with the model's place of the same name, then add the model's extra places.
  const used = new Set<ModelPlace>();
  const candidates: Candidate[] = [];
  const named = page.facts.filter((f) => f.name);
  const anonymous = page.facts.find((f) => !f.name && f.lat !== undefined);
  for (const fact of named) {
    const match = models.find((m) => !used.has(m) && similarNames(m.name, fact.name!)) ?? (named.length === 1 && models.length === 1 ? models[0] : undefined);
    if (match) used.add(match);
    candidates.push(merge(page, fact, match, vocab));
  }
  // A Google Maps link is exactly one place: the model only fills its details.
  const rest = page.kind === 'google' ? [] : models.filter((m) => !used.has(m));
  for (const m of rest) {
    // A page-level position only belongs to the page's single place.
    candidates.push(merge(page, !named.length && rest.length === 1 ? anonymous : undefined, m, vocab));
  }
  if (!candidates.length && anonymous) candidates.push(merge(page, anonymous, undefined, vocab));
  if (!candidates.length) {
    fail(
      422,
      page.kind === 'instagram'
        ? 'Instagram n’a rien laissé lire de ce post : ajoutez le nom du lieu dans votre message'
        : 'Aucune adresse trouvée sur cette page',
    );
  }
  // Several places from one post: the cover photo belongs to none of them in particular.
  if (candidates.length > 1) for (const c of candidates) if (c.image_url === page.image) c.image_url = c.image_credit = null;

  return finish(page, candidates, warnings);
}

/** Positions, missing address parts and duplicates, shared by links and typed text. */
async function finish(page: Page, candidates: Candidate[], warnings: string[]): Promise<Analysis> {
  for (const c of candidates) {
    if (!c.name) c.name = page.title.slice(0, 120) || 'Sans nom';
    if (c.lat === null) await geocode(c);
    else if (!c.address || !c.city) await reverse(c);
    // No position: ask the member rather than guess (alternatives to pick from, or POST /import/locate).
    if (c.lat === null) c.alternatives = await suggest(c);
    c.duplicate = findDuplicate(c);
  }
  return { url: page.kind === 'text' ? '' : page.url.href, kind: page.kind, candidates, warnings };
}

/**
 * A name and/or an address typed by a member ("Filet du pêcheur, rue de la République, Saint-François").
 * Ollama tells the name from the address; without it, Photon looks the whole text up.
 */
export async function analyzeText(text: string): Promise<Analysis> {
  const page: Page = { kind: 'text', url: new URL('about:blank'), title: '', description: '', siteName: '', image: null, text, facts: [] };
  const vocab = vocabulary();
  const warnings: string[] = [];
  let candidates: Candidate[];
  if (ollamaConfigured()) {
    candidates = (await askModel(page, '', vocab))
      // A town is not a place to eat: the model mistook "à Colombes" for the name.
      .filter((m) => !m.city || distance(normalize(m.name), normalize(m.city)) > 2)
      .map((m) => merge(page, undefined, m, vocab));
  } else {
    warnings.push('Ollama n’est pas configuré : vérifiez le nom, puis choisissez la catégorie et les tags');
    candidates = [await fromPhoton(text, page, vocab)];
  }
  if (!candidates.length) fail(422, 'Je n’ai pas reconnu le nom du lieu : tapez-le, suivi de la ville (« La Fleur de sel, Colombes »)');
  for (const c of candidates) c.source_url = '';
  return finish(page, candidates, warnings);
}

/**
 * Whether a hit is what the member typed: its name (or its street) is in the text, and the words
 * left over, if any, name its town. "La Fleur de sel, Colombes" is not the Fleur de sel of Dourdan.
 */
/** The hit's address, with the house number the member typed when Photon only knows the street ("12 rue Saint-Denis"). */
function addressOf(hit: PhotonFeature, text: string) {
  const found = featureAddress(hit.properties);
  const number = hit.properties.type === 'street' ? text.match(/(?:^|[\s,])(\d{1,4}\s?(?:bis|ter)?)[\s,]+(?=\p{L})/iu)?.[1] : undefined;
  return { ...found, address: number && found.address ? `${number} ${found.address}` : found.address };
}

/** An address the text names: the street itself, or a house on it — never a station or a shop that happens to bear the town's name. */
function isAddressOf(hit: PhotonFeature, text: string) {
  const p = hit.properties;
  const street = p.type === 'street' ? p.name : p.type === 'house' ? p.street : undefined;
  return Boolean(street) && fits(hit, text, words(street!));
}

function fits(hit: PhotonFeature, text: string, label = words(hit.properties.name || hit.properties.street || '')) {
  const typed = words(text);
  if (!label.size || [...label].filter((w) => typed.has(w)).length / label.size < 0.6) return false;
  const rest = [...typed].filter((w) => !label.has(w) && !/^\d+[a-z]?$/.test(w) && !VAGUE.has(w));
  if (!rest.length) return true;
  const town = normalize(featureAddress(hit.properties).city).split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !VAGUE.has(w));
  return rest.some((w) => w.length >= 4 && town.some((t) => distance(w, t) <= (t.length > 6 ? 2 : 1)));
}
const VAGUE = new Set(['saint', 'sainte', 'sur', 'sous', 'pres', 'cote', 'rue', 'avenue', 'place', 'boulevard', 'quartier', 'centre', 'ville', 'est', 'cest']);

async function fromPhoton(text: string, page: Page, vocab: ReturnType<typeof vocabulary>): Promise<Candidate> {
  const c = merge(page, undefined, undefined, vocab);
  c.name = text.slice(0, 120);
  // The place by its name (in the town the text ends with), and the street the text may name, at once.
  // Anything else is a guess: the member is asked instead.
  const [, streets] = await Promise.all([geocode(c), search(text, { food: false, limit: 5 })]);
  const street = c.lat === null ? streets.find((h) => isAddressOf(h, text)) : undefined;
  if (street) {
    Object.assign(c, addressOf(street, text));
    place(c, street);
  }
  // "Chez Gladines, 30 rue des Cinq-Diamants, Paris" → "Chez Gladines".
  const [head, ...rest] = c.name.split(/\s*[,;\n]\s*/);
  if (rest.length && head.length >= 2 && !/^(\d|(rue|avenue|av|bd|boulevard|place|quai|cours|chemin|allée|impasse|route)\b)/iu.test(head)) c.name = head;
  return c;
}

const COUNTRIES = /^(france|england|scotland|wales|united kingdom|royaume[- ]uni|uk|espagne|spain|españa|italie|italy|italia|belgique|belgium|suisse|switzerland|portugal|allemagne|germany|deutschland|etats[- ]unis|united states|usa)$/i;
const POSTCODE = /\b(\d{4,5}|[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2})\b/;

/**
 * Splits a full postal address as apps export it ("153 Quai de Valmy, 75010 Paris, France",
 * "Yalding House, 152 Great Portland St, London, W1W 6AJ, England") into the street and the town.
 */
export function splitAddress(full: string): { address: string; city: string } {
  let parts = full.split(',').map((p) => p.trim()).filter((p) => p && !COUNTRIES.test(normalize(p)));
  // No commas: "43 Rue Richer 75009 Paris France", "49 rue D'Enghien Paris Île-de-France 75010".
  if (parts.length === 1 && POSTCODE.test(parts[0])) {
    const words = parts[0].replace(/\s+(france|england|uk|espagne|spain)$/i, '').replace(/\s*île-de-france\b/i, '').split(/\s+/);
    const at = words.findIndex((w, k) => k > 1 && POSTCODE.test(w));
    parts = at === words.length - 1
      ? [words.slice(0, -2).join(' '), `${words.at(-1)} ${words.at(-2)}`] // the town just before the postcode
      : [words.slice(0, at).join(' '), words.slice(at).join(' ')];
  }
  const town = (s: string) => s.replace(POSTCODE, '').replace(/[- ]\d{1,2}\s*(e|er|eme|ème)\b([- ]arrondissement)?/i, '').replace(/île-de-france/i, '').trim();
  const i = parts.findIndex((p, k) => k > 0 && POSTCODE.test(p));
  let city = '';
  let street = parts;
  if (i > 0) {
    city = town(parts[i]);
    street = parts.slice(0, i);
    // "London, W1W 6AJ": the postcode stands alone after the town.
    if (!city && i > 1) [city, street] = [town(parts[i - 1]), parts.slice(0, i - 1)];
  } else if (parts.length > 1 && !/^\d/.test(parts.at(-1)!)) {
    city = town(parts.at(-1)!);
    street = parts.slice(0, -1);
  }
  // A town repeated before the street ("Paris-2E-Arrondissement, 111 Rue Réaumur").
  street = street.filter((p) => !city || normalize(town(p)) !== normalize(city));
  return { address: street.join(', ').slice(0, 300), city: city.slice(0, 120) };
}

/**
 * A place exported from another app (a Mapstr CSV): its name and full address are known, so no
 * model is needed and one or two Photon requests do (an import of a hundred places must not get
 * the server blocked): the place by its name at that address, else the address itself, else the
 * member is asked, with the look-alikes found on the way. Nothing is saved.
 */
export async function analyzePlace(name: string, fullAddress: string): Promise<Analysis> {
  const c = blank(name);
  Object.assign(c, splitAddress(fullAddress));
  // Native names ("London"), as the export spells its towns.
  const opts = { food: false, limit: 10, lang: 'default' };
  const here = (h: PhotonFeature) => !c.city || inCity(h, c.city);
  const byName = await photonOrNull(searchPath(`${name} ${c.address} ${c.city}`, opts));
  let hit = byName?.find((h) => named(h, name) && here(h));
  let byAddress: PhotonFeature[] | null = [];
  if (!hit && c.address) {
    byAddress = await photonOrNull(searchPath(`${c.address} ${c.city}`, opts));
    hit = byAddress?.find((h) => named(h, name) && here(h)) ?? byAddress?.find((h) => isAddressOf(h, c.address) && here(h));
  }
  if (!hit && byName === null && byAddress === null) fail(503, 'La recherche de lieux (Photon) ne répond pas, nouvel essai dans un instant');
  if (hit) {
    const known = c.address;
    place(c, hit);
    c.address = known || c.address;
  } else {
    c.alternatives = [...(byName ?? []), ...(byAddress ?? [])]
      .filter((h) => h.properties.name && isVenue(h) && closeNames(h.properties.name, name) && here(h))
      .slice(0, 3)
      .map((h) => {
        const [lng, lat] = h.geometry.coordinates;
        const alt = { name: h.properties.name!.slice(0, 120), ...featureAddress(h.properties), lat, lng, duplicate: null };
        return { ...alt, duplicate: findDuplicate({ ...c, ...alt, website: '' }) };
      });
  }
  c.duplicate = findDuplicate(c);
  return { url: '', kind: 'text', candidates: [c], warnings: [] };
}

/** Downloads a candidate's photo with the same guards as the page itself. */
export async function fetchImage(url: string): Promise<Buffer> {
  const res = await safeGet(url, { maxBytes: 12 * 1024 * 1024, accept: 'image/avif,image/webp,image/*;q=0.9', timeout: 15_000 });
  if (res.status !== 200 || !/^image\//i.test(res.contentType)) throw new FetchBlocked('Photo indisponible');
  return res.body;
}
