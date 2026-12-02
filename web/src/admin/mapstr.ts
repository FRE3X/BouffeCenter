/** Reading a Mapstr export (CSV: date, name, address, icon, userComment, rating, tags, photos). */

export type MapstrPlace = {
  name: string;
  address: string;
  /** Mapstr's icon: restaurant, bar, cafe, nightclub, supermarket, generic… */
  icon: string;
  tags: string[];
  /** Mapstr's "À essayer" tag means not been there yet. */
  tried: boolean;
  /** Out of 10 (Mapstr rates out of 5). */
  rating: number | null;
  comment: string;
  photos: string[];
};

/** RFC 4180: quoted fields, doubled quotes, commas and line breaks inside quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const src = text.replace(/^﻿/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') (field += '"'), i++;
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') row.push(field), (field = '');
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field), rows.push(row), (row = []), (field = '');
    } else field += ch;
  }
  if (field || row.length) row.push(field), rows.push(row);
  return rows.filter((r) => r.some((f) => f.trim()));
}

const TO_TRY = /^[àa] essayer$/i;

export function readMapstr(text: string): MapstrPlace[] {
  const [header, ...lines] = parseCsv(text);
  const col = (name: string) => header?.findIndex((h) => h.trim().toLowerCase() === name.toLowerCase()) ?? -1;
  const at = { name: col('name'), address: col('address'), icon: col('icon'), comment: col('userComment'), rating: col('rating'), tags: col('tags'), photos: col('photos') };
  if (at.name < 0 || at.address < 0) throw new Error('Ce fichier n’est pas un export Mapstr : il lui manque les colonnes « name » et « address ».');
  return lines
    .map((f) => {
      const tags = (f[at.tags] ?? '').split('#').map((t) => t.trim()).filter(Boolean);
      const stars = Number.parseFloat((f[at.rating] ?? '').replace(',', '.'));
      return {
        name: (f[at.name] ?? '').trim().slice(0, 120),
        address: (f[at.address] ?? '').trim().slice(0, 300),
        icon: (f[at.icon] ?? '').trim().toLowerCase(),
        tags: [...new Map(tags.filter((t) => !TO_TRY.test(t)).map((t) => [t.toLowerCase(), t.toLowerCase().slice(0, 40)])).values()],
        tried: !tags.some((t) => TO_TRY.test(t)),
        // 4.5 stars → 9/10, by steps of 0.5.
        rating: Number.isFinite(stars) && stars > 0 ? Math.min(10, Math.max(1, Math.round(stars * 4) / 2)) : null,
        comment: (f[at.comment] ?? '').trim().slice(0, 5000),
        photos: (f[at.photos] ?? '').split(',').map((u) => u.trim()).filter((u) => /^https?:\/\//.test(u)).slice(0, 6),
      };
    })
    .filter((p) => p.name);
}

/** Mapstr's icons, as words a category may be named after. */
export const ICON_WORDS: Record<string, string[]> = {
  restaurant: ['restaurant', 'restaurants'],
  bar: ['bar', 'bars'],
  nightclub: ['bar', 'bars'],
  cafe: ['cafe', 'cafes', 'coffee shop'],
  bakery: ['boulangerie', 'boulangeries'],
  supermarket: ['epicerie', 'epiceries', 'epicerie fine', 'traiteur'],
};
