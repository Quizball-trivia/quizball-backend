/**
 * Loads the Season 3 sticker album into sticker_defs.
 *
 *   npx tsx scripts/seed-stickers.ts --file <album.json> [--apply]   real album (kept in the private store, never here)
 *   npx tsx scripts/seed-stickers.ts --placeholder [--apply]         invented placeholders, local databases only
 *
 * album.json: [{ id, code, page_key, page_order, slot, finish: base|shiny|extra, page_name: {en,…}, name: {en,…}, art, accent }].
 * Upserts by id; never deletes (a sticker players hold stays). Dry run unless --apply.
 */
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import 'dotenv/config';
import { STICKER_ALBUM } from '../src/modules/stickers/stickers.service.js';

interface Def { id: string; code: string; page_key: string; page_order: number; slot: number; finish: 'base' | 'shiny' | 'extra'; page_name: Record<string, string>; name: Record<string, string>; art: string | null; accent: string | null }

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const fileAt = args.indexOf('--file');
const url = process.env.DATABASE_URL ?? '';
const local = /@(127\.0\.0\.1|localhost)(:\d+)?\//.test(url);

/** Invented pages and generic sticker names only: no real player, club, ground or moment. */
function placeholders(): Def[] {
  const pages = [
    ['GEO', 'Georgia', '#D93A3A'], ['BRA', 'Brazil', '#2E9E5B'], ['ESP', 'Spain', '#E0A81E'], ['TUR', 'Turkey', '#C8312E'],
    ['MEX', 'Mexico', '#2E8B57'], ['ARG', 'Argentina', '#6CB4E8'], ['GRE', 'Greece', '#3C7DD9'], ['FRA', 'France', '#3D5BD9'],
    ['GER', 'Germany', '#4A4A4A'], ['POR', 'Portugal', '#B3262E'], ['UKR', 'Ukraine', '#2F6FD6'], ['WLD', 'World', '#1CB0F6'],
  ] as const;
  const slots = [
    ['Famous moment', 'moment'], ['Stadium', 'stadium'], ['Legend', 'legend'], ['The crowd', 'crowd'],
    ['Late winner', 'goal'], ['Cup lift', 'trophy'], ['Derby night', 'crowd'], ['Captain', 'legend'],
  ] as const;
  const out: Def[] = [];
  pages.forEach(([key, page, accent], p) => {
    const base = { page_key: key, page_order: p + 1, page_name: { en: page }, accent };
    slots.forEach(([name, art], s) => out.push({ ...base, id: `S${STICKER_ALBUM}-${key}-${String(s + 1).padStart(2, '0')}`, code: `${key} ${String(s + 1).padStart(2, '0')}`, slot: s + 1, finish: 'base', name: { en: name }, art }));
    out.push({ ...base, id: `S${STICKER_ALBUM}-${key}-09`, code: `${key} 09`, slot: 9, finish: 'shiny', name: { en: 'Team badge' }, art: 'trophy' });
    out.push({ ...base, id: `S${STICKER_ALBUM}-${key}-X`, code: `${key} ★`, slot: 10, finish: 'extra', name: { en: 'Extra · Gold' }, art: 'trophy', accent: '#C99A1E' });
  });
  return out;
}

async function main() {
  let defs: Def[];
  if (args.includes('--placeholder')) {
    if (!local) throw new Error('--placeholder writes invented stickers: local databases only');
    defs = placeholders();
  } else if (fileAt >= 0 && args[fileAt + 1]) {
    defs = JSON.parse(readFileSync(args[fileAt + 1]!, 'utf8')) as Def[];
  } else {
    throw new Error('Pass --file <album.json> or --placeholder');
  }
  const counts = defs.reduce<Record<string, number>>((m, d) => ({ ...m, [d.finish]: (m[d.finish] ?? 0) + 1 }), {});
  console.log(`album ${STICKER_ALBUM}: ${defs.length} stickers (${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ')}) → ${local ? 'local' : 'REMOTE'} database${apply ? '' : ' (dry run)'}`);
  if (!apply) return;
  const sql = postgres(url, { max: 1, prepare: false });
  try {
    await sql.begin(async (tx) => {
      for (const d of defs) {
        await tx`
          INSERT INTO sticker_defs (id, album, code, page_key, page_order, slot, finish, page_name, name, art, accent)
          VALUES (${d.id}, ${STICKER_ALBUM}, ${d.code}, ${d.page_key}, ${d.page_order}, ${d.slot}, ${d.finish}, ${tx.json(d.page_name)}, ${tx.json(d.name)}, ${d.art}, ${d.accent})
          ON CONFLICT (id) DO UPDATE SET code = EXCLUDED.code, page_key = EXCLUDED.page_key, page_order = EXCLUDED.page_order, slot = EXCLUDED.slot,
            finish = EXCLUDED.finish, page_name = EXCLUDED.page_name, name = EXCLUDED.name, art = EXCLUDED.art, accent = EXCLUDED.accent, is_active = true`;
      }
    });
    console.log('applied');
  } finally {
    await sql.end();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
