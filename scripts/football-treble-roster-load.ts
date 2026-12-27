/**
 * Loads Football Treble's footballers and leagues (one `room_pool` item, tag `roster`) from a private file and switches
 * the earlier lists off in the same transaction; matches already dealt keep their own copy.
 *   npx tsx scripts/football-treble-roster-load.ts --file <roster.json> --release <YYYY-MM-DD> [--apply]
 * Reads DATABASE_URL; without --apply it only checks the file and says what would change. To undo, load the earlier file
 * under a new release. The file is content: it never goes into this repository.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import postgres from 'postgres';
import { rosterFits, rosterSchema, ROSTER_TAG } from '../src/modules/room/games/football-treble/football-treble.room.js';
import { ROOM_LOCALES } from '../src/modules/room/room.types.js';

const { values: args } = parseArgs({ options: { file: { type: 'string' }, release: { type: 'string' }, apply: { type: 'boolean', default: false } } });
if (!args.file || !/^\d{4}-\d{2}-\d{2}[a-z]?$/.test(args.release ?? '')) throw new Error('--file and --release YYYY-MM-DD are required');
const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');

const { leagues, players } = rosterSchema.parse(JSON.parse(await readFile(args.file, 'utf8')));
const roster = { leagues, players };
if (!rosterFits(roster)) throw new Error('A league square has no footballers, a footballer has no league, or an id repeats (footballer or league)');
const missing = leagues.flatMap((l) => ROOM_LOCALES.filter((lang) => !l.name[lang]?.trim()).map((lang) => `${l.id}:${lang}`));
if (missing.length > 0) throw new Error(`League names missing: ${missing.join(', ')}`);

const itemId = `roster-${args.release}`;
const { username, hostname, pathname } = new URL(url);
console.log(`Database: ${username}@${hostname}${pathname}`);
const sql = postgres(url, { max: 1, prepare: false, onnotice: () => undefined });
try {
  await sql.begin(async (transaction) => {
    const tx = transaction as unknown as typeof sql;
    await tx`SET LOCAL lock_timeout = '5s'`;
    // Two loads at once would each leave their own list on.
    await tx`SELECT pg_advisory_xact_lock(hashtext('football_treble:roster'))`;
    const live = await tx<Array<{ item_id: string; payload: typeof roster }>>`
      SELECT item_id, payload FROM room_pool WHERE game = 'football_treble' AND enabled AND tags @> ${[ROSTER_TAG]}::text[] ORDER BY updated_at DESC FOR UPDATE`;
    const before = new Map((live[0]?.payload.players ?? []).map((p) => [p.id, `${p.name} (${p.club}, ${p.league}, ${p.points})`]));
    for (const p of players) {
      const now = `${p.name} (${p.club}, ${p.league}, ${p.points})`;
      if (before.get(p.id) !== now) console.log(`${p.id}: ${before.get(p.id) ?? 'new'} -> ${now}`);
      before.delete(p.id);
    }
    for (const [id, was] of before) console.log(`${id}: ${was} -> gone`);
    const names = (list: typeof leagues) => new Map(list.map((l) => [l.id, JSON.stringify([l.short, ROOM_LOCALES.map((lang) => l.name[lang])])]));
    const [was, is] = [names(live[0]?.payload.leagues ?? []), names(leagues)];
    const changed = [...new Set([...was.keys(), ...is.keys()])].filter((id) => was.get(id) !== is.get(id));
    if (changed.length > 0) console.log(`leagues new, gone or renamed: ${changed.join(', ')}`);
    console.log(`${players.length} footballers, ${leagues.length} leagues; on now: ${live.map((r) => r.item_id).join(', ') || 'none'}`);
    if (!args.apply) { console.log('Checked only. Add --apply to load it.'); return; }
    await tx`UPDATE room_pool SET enabled = false, updated_at = now() WHERE game = 'football_treble' AND enabled AND tags @> ${[ROSTER_TAG]}::text[]`;
    const fingerprint = createHash('sha256').update(`${itemId}:${JSON.stringify(roster)}`).digest('hex').slice(0, 40);
    await tx`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('football_treble', ${itemId}, 'easy', ${fingerprint}, ${tx.json(roster)}, ${[ROSTER_TAG]})`;
    console.log(`${itemId} is on.`);
  });
} finally { await sql.end(); }
