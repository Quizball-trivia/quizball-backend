/**
 * The per-game rank layer's season row, per environment. Dry run unless --write.
 *
 *   npx tsx scripts/rank-season.ts status
 *   npx tsx scripts/rank-season.ts open --number 3 [--write]
 *
 * `open` only inserts the season row the new ranked queues pin their results to; it refuses when a season is already
 * open or the number is not above every existing one. It is NOT the Season 3 production cutover: stopping the old
 * ladder's admission, draining it, snapshotting standings and resetting RP/AP/TP is a separate, owner-approved
 * operation (plan §5b.4–5b.7) that must run before this on staging and production. On a pilot environment (local, or
 * staging with one game switched on) opening the row alone is safe: nothing of the old ladder reads it.
 * Reads DATABASE_URL (never a :6543 transaction pooler: the script takes a transaction-scoped lock).
 */
import 'dotenv/config';
import postgres from 'postgres';

const [command, ...rest] = process.argv.slice(2);
const flag = (name: string): string | undefined => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined; };
const write = rest.includes('--write');
const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
if (/:6543\//.test(url)) throw new Error('Use a direct or session connection, not the :6543 transaction pooler');
const sql = postgres(url, { max: 1, onnotice: () => undefined });

try {
  const seasons = await sql<Array<{ id: number; number: number; status: string; starts_at: Date; ends_at: Date | null }>>`SELECT id, number, status, starts_at, ends_at FROM seasons ORDER BY number`;
  const [pending] = await sql<Array<{ outcomes: number; live: number }>>`
    SELECT (SELECT count(*)::int FROM rated_outcomes WHERE settled_at IS NULL) AS outcomes,
           (SELECT count(*)::int FROM rated_admissions a JOIN room_matches m ON m.id = a.match_id AND m.status IN ('ready', 'active') WHERE a.source = 'room') AS live`;
  console.log('seasons:', seasons.length === 0 ? 'none' : seasons.map((s) => `#${s.number} ${s.status}`).join(', '));
  console.log(`rated matches still live: ${pending.live}; results waiting to settle: ${pending.outcomes}`);
  if (command === 'open') {
    const number = Number(flag('number'));
    if (!Number.isInteger(number) || number < 1) throw new Error('--number <n> is required');
    if (seasons.some((s) => s.status === 'open')) throw new Error('A season is already open');
    if (seasons.some((s) => s.number >= number)) throw new Error(`Season numbers must grow (latest is #${Math.max(...seasons.map((s) => s.number))})`);
    if (!write) console.log(`dry run: would open season #${number} (add --write)`);
    else {
      const [row] = await sql<Array<{ id: number }>>`INSERT INTO seasons (number, status) VALUES (${number}, 'open') RETURNING id`;
      console.log(`opened season #${number} (id ${row.id})`);
    }
  } else if (command !== 'status') {
    throw new Error('Usage: rank-season.ts status | open --number <n> [--write]');
  }
} finally {
  await sql.end();
}
