<script lang="ts">
  import { onMount, tick } from 'svelte';
  import type { Category } from '../lib/types';
  import { icon } from '../lib/icons';
  import { ApiError, api, notify } from './client.svelte';
  import TagInput from './TagInput.svelte';

  let { ollama = false }: { ollama?: boolean } = $props();

  type Candidate = {
    name: string;
    address: string;
    city: string;
    lat: number | null;
    lng: number | null;
    location_source: 'link' | 'page' | 'geocode' | 'choice' | null;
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
    alternatives: Alternative[];
  };
  type Alternative = { name: string; address: string; city: string; lat: number; lng: number; duplicate: Candidate['duplicate'] };
  type Located = Pick<Candidate, 'lat' | 'lng' | 'address' | 'city' | 'location_source' | 'duplicate' | 'alternatives'>;
  type Ask = { role: 'bot'; ask: number; name: string; city: string; state: 'open' | 'searching' | 'located' | 'draft'; reply: string; missed: string };
  type Analysis = { url: string; kind: string; candidates: Candidate[]; warnings: string[] };
  type Row = Candidate & { key: number; selected: boolean; tried: boolean; photo: boolean; open: boolean; sameAs: string | null };
  type Link = { url?: string; text?: string; state: 'waiting' | 'working' | 'done' | 'error'; found?: number; error?: string };
  type Message =
    | { role: 'user'; text: string }
    | { role: 'bot'; links: Link[]; note: string; warnings: string[] }
    | { role: 'bot'; text: string; created?: { id: number; name: string; published: boolean }[] }
    | Ask;

  let categories = $state<Category[]>([]);
  let draft = $state('');
  let messages = $state<Message[]>([]);
  let rows = $state<Row[]>([]);
  let busy = $state(false);
  let creating = $state(false);
  let thread: HTMLDivElement;
  let nextKey = 0;

  const selected = $derived(rows.filter((r) => r.selected));
  const drafts = $derived(selected.filter((r) => r.lat === null).length);
  const placeCategories = $derived(categories.filter((c) => c.applies_to !== 'recipes'));

  onMount(async () => {
    categories = await api.get<Category[]>('/categories');
  });

  const URL_RE = /https?:\/\/[^\s<>"'«»]+/gi;

  function scrollDown() {
    tick().then(() => thread?.lastElementChild?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
  }

  function send() {
    const text = draft.trim();
    if (!text) return;
    // Trailing punctuation pasted with a link is not part of it.
    const urls = [...new Set((text.match(URL_RE) ?? []).map((u) => u.replace(/[),.;!?]+$/, '')))];
    messages.push({ role: 'user', text });
    draft = '';
    if (!urls.length) {
      // No link: each line is a place typed by hand (a name, an address, or both).
      const lines = text.split('\n').map((l) => l.trim()).filter((l) => l.length >= 3);
      if (!lines.length) {
        messages.push({ role: 'bot', text: 'Tapez au moins un nom ou une adresse, ou collez un lien.' });
        return scrollDown();
      }
      if (lines.length > 20) messages.push({ role: 'bot', text: `Ça fait ${lines.length} lignes : j’analyse les 20 premières, renvoyez les autres ensuite.` });
      messages.push({ role: 'bot', links: lines.slice(0, 20).map((line) => ({ text: line.slice(0, 500), state: 'waiting' })), note: '', warnings: [] });
      scrollDown();
      return run();
    }
    if (urls.length > 20) {
      messages.push({ role: 'bot', text: `Ça fait ${urls.length} liens : j’analyse les 20 premiers, renvoyez les autres ensuite.` });
    }
    // Words around the links are a hint for every link of this message ("tous à Lyon", the name for an Instagram post…).
    const note = text.replace(URL_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, 1000);
    messages.push({ role: 'bot', links: urls.slice(0, 20).map((url) => ({ url, state: 'waiting' })), note, warnings: [] });
    scrollDown();
    run();
  }

  const normalize = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

  function distanceM(a: { lat: number | null; lng: number | null }, b: { lat: number | null; lng: number | null }) {
    if (a.lat === null || b.lat === null || a.lng === null || b.lng === null) return Infinity;
    const rad = Math.PI / 180;
    const h = Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
    return 12_742_000 * Math.asin(Math.sqrt(h));
  }

  function addCandidates(list: Candidate[]) {
    for (const c of list) {
      // The same place pasted twice (a Google Maps link and its Instagram post, say).
      const twin = rows.find((r) => normalize(r.name) === normalize(c.name) && (distanceM(r, c) < 250 || r.lat === null || c.lat === null));
      const key = nextKey++;
      // Without a position, ask where it is rather than silently creating a draft.
      rows.push({ ...c, key, selected: !c.duplicate && !twin && c.lat !== null, tried: false, photo: Boolean(c.image_url), open: false, sameAs: twin ? twin.name : null });
      if (c.lat === null && !twin) messages.push({ role: 'bot', ask: key, name: c.name, city: c.city, state: 'open', reply: '', missed: '' });
    }
  }

  const rowOf = (m: Ask) => rows.find((r) => r.key === m.ask);

  function settle(m: Ask, r: Row, where: Omit<Located, 'alternatives'>) {
    Object.assign(r, where, { address: where.address || r.address, city: where.city || r.city, alternatives: [] });
    r.selected = !r.duplicate && !r.sameAs;
    m.state = 'located';
    scrollDown();
  }

  function choose(m: Ask, alt: Alternative) {
    const r = rowOf(m);
    if (r) settle(m, r, { ...alt, location_source: 'choice' });
  }

  async function answer(m: Ask) {
    const r = rowOf(m);
    const hint = m.reply.trim();
    if (!r || hint.length < 2 || m.state === 'searching') return;
    m.state = 'searching';
    m.missed = '';
    try {
      const res = await api.post<Located>('/places/import/locate', { name: r.name, hint, city: r.city });
      if (res.lat !== null) return settle(m, r, res);
      r.alternatives = res.alternatives;
      m.missed = hint;
      m.state = 'open';
    } catch (e) {
      m.state = 'open';
      notify((e as Error).message, 'error');
    }
  }

  function keepDraft(m: Ask) {
    const r = rowOf(m);
    if (r) r.selected = true;
    m.state = 'draft';
  }

  function showAsk(key: number) {
    const el = document.getElementById(`ask-${key}`);
    el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    el?.querySelector('input')?.focus({ preventScroll: true });
  }

  async function run() {
    if (busy) return;
    busy = true;
    try {
      for (;;) {
        const msg = messages.find((m): m is Extract<Message, { links: Link[] }> => 'links' in m && m.links.some((l) => l.state === 'waiting'));
        if (!msg) break;
        const link = msg.links.find((l) => l.state === 'waiting')!;
        link.state = 'working';
        for (let attempt = 0; ; attempt++) {
          try {
            const res = await api.post<Analysis>('/places/import/analyze', link.url ? { url: link.url, note: msg.note } : { text: link.text });
            addCandidates(res.candidates);
            link.state = 'done';
            link.found = res.candidates.length;
            for (const w of res.warnings) if (!msg.warnings.includes(w)) msg.warnings.push(w);
            break;
          } catch (e) {
            // Ollama is busy with something else (a recipe draft): wait a little.
            if (e instanceof ApiError && e.status === 429 && attempt < 20) {
              await new Promise((r) => setTimeout(r, 3000));
              continue;
            }
            link.state = 'error';
            link.error = (e as Error).message;
            break;
          }
        }
      }
    } finally {
      busy = false;
      scrollDown();
    }
  }

  async function create() {
    if (!selected.length) return;
    creating = true;
    try {
      const res = await api.post<{ created: { id: number; slug: string; name: string; published: boolean; photo: boolean | null }[] }>('/places/batch', {
        places: selected.map((r) => ({
          name: r.name.trim() || 'Sans nom',
          address: r.address,
          city: r.city,
          ...(r.lat !== null && r.lng !== null ? { lat: r.lat, lng: r.lng } : {}),
          category_id: r.category_id,
          tags: r.tags,
          price_level: r.price_level,
          phone: r.phone,
          website: r.website,
          instagram: r.instagram,
          hours: r.hours,
          description: r.description,
          tried: r.tried,
          published: true,
          image_url: r.photo ? r.image_url : null,
          image_credit: r.photo ? r.image_credit : null,
        })),
      });
      const done = new Set(selected.map((r) => r.key));
      rows = rows.filter((r) => !done.has(r.key));
      const drafted = res.created.filter((c) => !c.published).length;
      const lostPhotos = res.created.filter((c) => c.photo === false).length;
      messages.push({
        role: 'bot',
        text: [
          `${res.created.length} adresse${res.created.length > 1 ? 's créées' : ' créée'}`,
          drafted ? ` dont ${drafted} en brouillon, à placer sur la carte` : '',
          '.',
          lostPhotos ? ` ${lostPhotos} photo${lostPhotos > 1 ? 's n’ont' : ' n’a'} pas pu être importée${lostPhotos > 1 ? 's' : ''}.` : '',
        ].join(''),
        created: res.created,
      });
      notify('Adresses créées');
      scrollDown();
    } catch (e) {
      notify((e as Error).message, 'error');
    } finally {
      creating = false;
    }
  }

  const sourceLabel = (c: Candidate) =>
    c.location_source === 'link'
      ? 'position du lien'
      : c.location_source === 'page'
        ? 'position lue sur la page'
        : c.location_source === 'choice'
          ? 'lieu choisi dans les suggestions'
          : c.location_source === 'geocode'
            ? 'position trouvée par recherche, à vérifier'
            : '';
  const where = (a: { address: string; city: string }) => [a.address, a.city].filter(Boolean).join(', ');
  const host = (u: string) => URL.parse(u)?.hostname.replace(/^www\./, '') ?? u;
  const osm = (r: Row) => `https://www.openstreetmap.org/?mlat=${r.lat}&mlon=${r.lng}#map=18/${r.lat}/${r.lng}`;
</script>

<div class="toolbar">
  <a class="btn small" href="#/adresses">{@html icon('arrow-left', 16)} Adresses</a>
  <h1 style="margin:0">Importer des adresses</h1>
</div>

<div class="chat card">
  <div class="thread" bind:this={thread} aria-live="polite">
    <div class="msg bot">
      <p>
        Collez un ou plusieurs liens (Google Maps, site d’un restaurant, post Instagram ou TikTok), ou tapez simplement un nom et une adresse,
        une adresse par ligne. Je lis chaque entrée{ollama ? ', Ollama en tire les infos' : ''} et je vous propose les adresses à valider. À côté de liens,
        quelques mots servent d’indice (« tous à Lyon », le nom du lieu d’un post Instagram).
      </p>
      {#if !ollama}
        <p class="muted small">Ollama n’est pas configuré : seuls les liens Google Maps et les pages avec des données structurées seront lus, et une adresse tapée sera cherchée telle quelle sur la carte. Un admin peut le brancher dans Paramètres.</p>
      {/if}
    </div>
    {#each messages as m}
      {#if m.role === 'user'}
        <div class="msg user">{m.text}</div>
      {:else if 'links' in m}
        <div class="msg bot">
          <ul class="links">
            {#each m.links as l}
              <li class={l.state}>
                <span class="dot" aria-hidden="true">{#if l.state === 'done'}{@html icon('check', 14)}{:else if l.state === 'error'}{@html icon('x', 14)}{/if}</span>
                <span class="grow">
                  <span class="host">{l.url ? host(l.url) : l.text}</span>
                  <small>
                    {#if l.state === 'waiting'}En attente{:else if l.state === 'working'}Lecture{ollama ? ' et analyse' : ''}…{:else if l.state === 'done'}{l.found} adresse{(l.found ?? 0) > 1 ? 's' : ''} trouvée{(l.found ?? 0) > 1 ? 's' : ''}{:else}{l.error}{/if}
                  </small>
                </span>
              </li>
            {/each}
          </ul>
          {#each m.warnings as w}<p class="muted small">{w}</p>{/each}
        </div>
      {:else if 'ask' in m}
        {@const r = rowOf(m)}
        <div class="msg bot ask" id={`ask-${m.ask}`}>
          {#if m.state === 'located' && r}
            <p class="settled">{@html icon('map-pin', 15)}<span><strong>{r.name}</strong> placée : {where(r) || `${r.lat?.toFixed(5)}, ${r.lng?.toFixed(5)}`}.{#if r.duplicate} Elle est déjà sur la carte, je l’ai décochée.{/if}</span></p>
          {:else if m.state === 'draft'}
            <p>« {m.name} » sera créée en brouillon, à placer ensuite sur la carte.</p>
          {:else if !r}
            <p class="muted">« {m.name} » n’est plus dans la liste.</p>
          {:else}
            <p>
              {#if m.missed}Rien trouvé avec « {m.missed} ».{:else}Je n’ai pas trouvé <strong>{r.name}</strong>{r.city ? ` à ${r.city}` : ''}.{/if}
              {r.alternatives.length ? 'C’est l’un de ceux-là ?' : 'Où se trouve ce lieu ?'}
            </p>
            {#if r.alternatives.length}
              <ul class="choices">
                {#each r.alternatives as alt}
                  <li>
                    <button type="button" onclick={() => choose(m, alt)} disabled={m.state === 'searching'}>
                      <strong>{alt.name}</strong>
                      <small>{where(alt) || 'Adresse inconnue'}{alt.duplicate ? ' · déjà sur la carte' : ''}</small>
                    </button>
                  </li>
                {/each}
              </ul>
            {/if}
            <form
              class="reply"
              onsubmit={(e) => {
                e.preventDefault();
                answer(m);
              }}
            >
              <input
                bind:value={m.reply}
                placeholder={r.alternatives.length ? 'Sinon : ville, rue, quartier…' : 'Ville, rue, quartier…'}
                aria-label={`Où se trouve ${r.name} ?`}
                enterkeyhint="search"
              />
              <button class="btn small" disabled={m.reply.trim().length < 2 || m.state === 'searching'}>{m.state === 'searching' ? 'Recherche…' : 'Chercher'}</button>
            </form>
            <button type="button" class="link small" onclick={() => keepDraft(m)}>Garder en brouillon, je la placerai plus tard</button>
          {/if}
        </div>
      {:else}
        <div class="msg bot">
          <p>{m.text}</p>
          {#if m.created?.length}
            <p class="created">
              {#each m.created as c}<a href={`#/adresses/${c.id}`}>{c.name}</a>{/each}
            </p>
          {/if}
        </div>
      {/if}
    {/each}
  </div>
  <form
    class="composer"
    onsubmit={(e) => {
      e.preventDefault();
      send();
    }}
  >
    <textarea
      bind:value={draft}
      rows="2"
      placeholder="https://maps.app.goo.gl/…&#10;Filet du pêcheur, rue de la République, Saint-François"
      aria-label="Liens ou adresses à importer"
      onkeydown={(e) => e.key === 'Enter' && !e.shiftKey && !e.isComposing && (e.preventDefault(), send())}
    ></textarea>
    <button class="btn primary" disabled={!draft.trim()} aria-label="Envoyer">{@html icon('arrow-up', 18)}</button>
  </form>
</div>

{#if rows.length}
  <h2 class="review-title">À valider <span class="muted">({selected.length}/{rows.length})</span></h2>
  <div class="review">
    {#each rows as r (r.key)}
      <article class="card cand" class:off={!r.selected}>
        <div class="head">
          <input type="checkbox" bind:checked={r.selected} aria-label={`Créer ${r.name}`} />
          {#if r.image_url && r.photo}<img class="thumb" src={r.image_url} alt="" referrerpolicy="no-referrer" loading="lazy" />{/if}
          <div class="grow">
            <input class="name" bind:value={r.name} aria-label="Nom" />
            <small class="muted">
              {[r.address, r.city].filter(Boolean).join(', ') || 'Adresse inconnue'}{#if r.source_url}
                · <a href={r.source_url} target="_blank" rel="noopener noreferrer">{host(r.source_url)}</a>{/if}
            </small>
          </div>
        </div>

        {#if r.duplicate}
          <p class="warn">Déjà sur la carte : <a href={`#/adresses/${r.duplicate.id}`}>{r.duplicate.name}</a>. Cochez pour la créer quand même.</p>
        {:else if r.sameAs}
          <p class="warn">Même lieu qu’une autre ligne (« {r.sameAs} »).</p>
        {/if}

        <div class="row">
          <label class="field">
            <span>Catégorie</span>
            <select bind:value={r.category_id}>
              <option value={null}>Aucune</option>
              {#each placeCategories as cat}<option value={cat.id}>{cat.name}</option>{/each}
            </select>
          </label>
          <div class="field">
            <span>Tags</span>
            <TagInput bind:tags={r.tags} kind="place" />
          </div>
        </div>

        <p class="pos" class:missing={r.lat === null}>
          {@html icon('map-pin', 15)}
          {#if r.lat !== null}
            <a href={osm(r)} target="_blank" rel="noopener noreferrer">{r.lat.toFixed(5)}, {r.lng?.toFixed(5)}</a> <span class="muted">· {sourceLabel(r)}</span>
          {:else}
            <span>À localiser{r.selected ? ' : sera créée en brouillon.' : '.'}</span>
            {#if !r.selected}<button type="button" class="link" onclick={() => showAsk(r.key)}>Préciser où</button>{/if}
          {/if}
        </p>

        <div class="toggles">
          <label class="switch"><input type="checkbox" bind:checked={r.tried} /> Déjà testé</label>
          {#if r.image_url}<label class="switch"><input type="checkbox" bind:checked={r.photo} /> Photo ({r.image_credit})</label>{/if}
          <button type="button" class="btn small" onclick={() => (r.open = !r.open)} aria-expanded={r.open}>{r.open ? 'Moins' : 'Détails'}</button>
        </div>

        {#if r.open}
          <div class="details">
            <div class="row">
              <label class="field"><span>Adresse</span><input bind:value={r.address} /></label>
              <label class="field"><span>Ville</span><input bind:value={r.city} /></label>
            </div>
            <div class="field">
              <span>Gamme de prix</span>
              <div class="prices">
                {#each [1, 2, 3, 4] as level}
                  <button type="button" class="btn small" class:primary={r.price_level === level} onclick={() => (r.price_level = r.price_level === level ? null : level)}>{'€'.repeat(level)}</button>
                {/each}
              </div>
            </div>
            <label class="field"><span>Description</span><textarea bind:value={r.description} rows="2"></textarea></label>
            <div class="row">
              <label class="field"><span>Site web</span><input bind:value={r.website} type="url" /></label>
              <label class="field"><span>Téléphone</span><input bind:value={r.phone} type="tel" /></label>
              <label class="field"><span>Instagram</span><input bind:value={r.instagram} placeholder="compte" /></label>
            </div>
            <label class="field"><span>Horaires</span><textarea bind:value={r.hours} rows="2"></textarea></label>
          </div>
        {/if}
      </article>
    {/each}
  </div>

  <div class="save-bar">
    <span class="status sel">
      {selected.length ? `${selected.length} sélectionnée${selected.length > 1 ? 's' : ''}${drafts ? `, dont ${drafts} en brouillon` : ''}` : 'Rien de sélectionné'}
    </span>
    {#if selected.length < rows.length}
      <button class="btn" onclick={() => (rows = rows.filter((r) => r.selected))} disabled={creating}>Retirer les non cochées</button>
    {/if}
    <button class="btn primary" onclick={create} disabled={creating || busy || !selected.length}>
      {creating ? 'Création…' : `Créer ${selected.length} adresse${selected.length > 1 ? 's' : ''}`}
    </button>
  </div>
{/if}

<style>
  .toolbar h1 {
    font-size: clamp(1.4rem, 4vw, 2rem);
  }
  .chat {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 14px;
  }
  .thread {
    display: flex;
    flex-direction: column;
    gap: 10px;
    max-height: min(55vh, 520px);
    overflow-y: auto;
  }
  .msg {
    max-width: min(640px, 92%);
    padding: 10px 14px;
    border-radius: 16px;
    line-height: 1.45;
  }
  .msg p {
    margin: 0;
  }
  .msg p + p {
    margin-top: 8px;
  }
  .msg.user {
    align-self: flex-end;
    background: var(--accent);
    color: var(--accent-ink);
    border-bottom-right-radius: 4px;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .msg.bot {
    align-self: flex-start;
    background: var(--bg);
    border: 1px solid var(--line);
    border-bottom-left-radius: 4px;
  }
  .small {
    font-size: 0.85rem;
  }
  .links {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .links li {
    display: flex;
    gap: 10px;
    align-items: center;
  }
  .links .grow {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .links small {
    color: var(--muted);
  }
  .links .error small {
    color: var(--meh);
  }
  .host {
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .dot {
    flex: none;
    display: grid;
    place-items: center;
    width: 22px;
    height: 22px;
    border-radius: 50%;
    border: 2px solid var(--line);
    color: #fff;
  }
  .working .dot {
    border-color: var(--accent);
    border-right-color: transparent;
    animation: spin 0.8s linear infinite;
  }
  .done .dot {
    background: var(--accent);
    border-color: var(--accent);
  }
  .error .dot {
    background: var(--meh);
    border-color: var(--meh);
  }
  @keyframes spin {
    to {
      transform: rotate(1turn);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .working .dot {
      animation: none;
    }
  }
  .ask {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .settled {
    display: flex;
    gap: 6px;
    align-items: baseline;
  }
  .settled :global(svg) {
    flex: none;
    color: var(--accent);
    transform: translateY(2px);
  }
  .choices {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .choices button {
    width: 100%;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    padding: 9px 12px;
    border: 1px solid var(--line);
    border-radius: 12px;
    background: var(--surface);
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
    transition: border-color 0.15s, background-color 0.15s;
  }
  .choices button:hover:not(:disabled) {
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 6%, var(--surface));
  }
  .choices button:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .choices small {
    color: var(--muted);
  }
  .reply {
    display: flex;
    gap: 8px;
  }
  .reply input {
    flex: 1;
    min-width: 0;
  }
  .link {
    align-self: flex-start;
    padding: 0;
    border: 0;
    background: none;
    color: var(--accent);
    font: inherit;
    text-decoration: underline;
    text-underline-offset: 3px;
    cursor: pointer;
  }
  .link.small {
    font-size: 0.85rem;
    color: var(--muted);
  }
  .created {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 12px;
  }
  .composer {
    display: flex;
    gap: 8px;
    align-items: flex-end;
  }
  .composer textarea {
    flex: 1;
    min-height: 52px;
    max-height: 200px;
  }
  .composer .btn {
    width: 44px;
    height: 44px;
    padding: 0;
    flex: none;
  }
  .review-title {
    margin: 28px 0 12px;
  }
  .review {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 420px), 1fr));
    gap: 14px;
  }
  .cand {
    display: flex;
    flex-direction: column;
    gap: 10px;
    transition: opacity 0.15s;
  }
  .cand.off {
    opacity: 0.55;
  }
  .head {
    display: flex;
    gap: 10px;
    align-items: center;
  }
  .head input[type='checkbox'] {
    width: 20px;
    height: 20px;
    accent-color: var(--accent);
    flex: none;
  }
  .head .grow {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .head small {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .thumb {
    width: 56px;
    height: 56px;
    border-radius: 10px;
    object-fit: cover;
    flex: none;
  }
  .cand .name {
    font-weight: 700;
    font-size: 1.05rem;
    padding: 6px 10px;
  }
  .cand .field {
    margin-bottom: 0;
  }
  .warn {
    margin: 0;
    padding: 8px 12px;
    border-radius: 10px;
    font-size: 0.9rem;
    background: color-mix(in srgb, var(--accent) 10%, transparent);
  }
  .pos {
    margin: 0;
    display: flex;
    gap: 6px;
    align-items: center;
    flex-wrap: wrap;
    font-size: 0.9rem;
  }
  .pos :global(svg) {
    color: var(--accent);
  }
  .pos.missing {
    font-weight: 600;
  }
  .pos .link {
    font-weight: 400;
  }
  .toggles {
    display: flex;
    flex-wrap: wrap;
    gap: 10px 16px;
    align-items: center;
  }
  .toggles .btn {
    margin-left: auto;
  }
  .details {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding-top: 6px;
    border-top: 1px solid var(--line);
  }
  @media (max-width: 640px) {
    .sel {
      display: none;
    }
  }
  .prices {
    display: flex;
    gap: 6px;
  }
</style>
