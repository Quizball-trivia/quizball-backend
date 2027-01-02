/**
 * The daily player: plays every Play page game with the stored content, as a player would, and writes down what went
 * wrong. Reads only: it refuses to start on a database it could write to.
 * morning.md is the one page for people, report.md has everything.
 *   DB_READ_ONLY=on DATABASE_URL=… npx tsx scripts/daily-player/run.ts --out <folder> [--games a,b] [--days 30] [--sample 20] [--known <file.json>] [--womens-side <file.json>]
 *   --units a,b plays only these pieces of a game; --names off leaves the footballers' name lists out (typed games need them)
 *   --part 2/3 plays a third of the games into <folder>/part-2 (all of them in one process need more than 2 GB);
 *   --merge 3 then makes one report of the three. A part that was stopped is named in it with its games.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Outcome } from '../../src/modules/daily-player/daily-player.run.js';

const arg = (name: string): string | undefined => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? undefined : process.argv[i + 1]; };
const folder = arg('out');
if (!folder) throw new Error('--out <folder> is needed');
const [part, parts] = (arg('part') ?? '').split('/').map(Number);
const out = part ? join(folder, `part-${part}`) : folder;
mkdirSync(out, { recursive: true });
const { report, together } = await import('../../src/modules/daily-player/daily-player.report.js');
const { morning } = await import('../../src/modules/daily-player/daily-player.morning.js');
const jsonl = (rows: readonly unknown[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join('');
const finish = (outcome: Outcome, missing: string[] = []): string => {
  const { text, says } = report(outcome, new Date(), missing);
  writeFileSync(join(out, 'report.md'), text);
  writeFileSync(join(out, 'morning.md'), morning(outcome, new Date(), missing));
  writeFileSync(join(out, 'once.jsonl'), jsonl(outcome.once));
  writeFileSync(join(out, 'known.jsonl'), jsonl(outcome.known));
  writeFileSync(join(out, 'says'), says);
  return says;
};

if (arg('merge')) {
  const read = (n: number) => {
    const from = join(folder, `part-${n}`);
    const rows = (name: string) => (existsSync(join(from, name)) ? readFileSync(join(from, name), 'utf8') : '').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const { games, today, until } = existsSync(join(from, 'games.json')) ? JSON.parse(readFileSync(join(from, 'games.json'), 'utf8')) : { games: [{ id: '', name: `Part ${n}` }], today: '', until: '' };
    return { games, done: existsSync(join(from, 'says')) && readFileSync(join(from, 'says'), 'utf8') !== '', outcome: { today, until, lines: rows('lines.jsonl'), faults: rows('faults.jsonl'), known: rows('known.jsonl'), once: rows('once.jsonl') } };
  };
  const { outcome, missing } = together(Array.from({ length: Number(arg('merge')) }, (_, i) => read(i + 1)));
  writeFileSync(join(out, 'faults.jsonl'), jsonl(outcome.faults));
  writeFileSync(join(out, 'lines.jsonl'), jsonl(outcome.lines));
  console.log(finish(outcome, missing));
  process.exit(missing.length ? 3 : 0);
}

Object.assign(process.env, { DB_READ_ONLY: 'on', DB_POOL_MAX: process.env.DB_POOL_MAX ?? '2', DB_ACQUIRE_TIMEOUT_MS: '10000', DB_QUEUE_LIMIT: '500' });
// A .env file next to the code may bring these back: nothing of a daily run goes to the live Redis or the live logs.
const { config } = await import('../../src/core/config.js');
Object.assign(config, { REDIS_URL: undefined, GRAFANA_LOKI_URL: undefined });
delete process.env.REDIS_URL;
// Until the last line below nothing here is a result: a run that is stopped half way says so.
for (const name of ['says', 'lines.jsonl', 'faults.jsonl', 'known.jsonl', 'once.jsonl']) writeFileSync(join(out, name), '');
for (const name of ['report.md', 'morning.md']) writeFileSync(join(out, name), '# Not finished\n\nThe daily player was stopped before the end. What is missing here was not played.\n');

const { sql, disconnectDb } = await import('../../src/db/index.js');
const { contentGaps } = await import('../../src/modules/content-gaps/content-gaps.recorder.js');
const { loadNames } = await import('../../src/modules/daily-player/daily-player.names.js');
const { DAILY_PLAYERS } = await import('../../src/modules/daily-player/daily-player.games.js');
const { contextFor, playAll } = await import('../../src/modules/daily-player/daily-player.run.js');

/** A private list beside the reports; nothing when it is not there. */
const listFrom = (name: string) => { const file = arg(name); return file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []; };
const wanted = arg('games')?.split(',');
if (!wanted && !(part && parts! >= 3)) throw new Error('All games in one process need too much memory: --part 1/3, 2/3, 3/3 and then --merge 3, or --games');
const onlyUnits = arg('units')?.split(',');
const size = Math.ceil(DAILY_PLAYERS.length / (parts || 1));
const games = (part ? DAILY_PLAYERS.slice((part - 1) * size, part * size) : DAILY_PLAYERS).filter((p) => !wanted || wanted.includes(p.id))
  .map((p) => (onlyUnits ? { ...p, units: async (c: Parameters<typeof p.units>[0]) => (await p.units(c)).filter((u) => onlyUnits.includes(u.id)) } : p));
const ctx = contextFor(new Date(arg('now') ?? Date.now()), { days: Number(arg('days') ?? 30), sample: Number(arg('sample') ?? 20), womensSide: listFrom('womens-side') });
writeFileSync(join(out, 'games.json'), JSON.stringify({ today: ctx.today, until: ctx.until, games: games.map(({ id, name }) => ({ id, name })) }));

// A refused answer of the daily player is not a player's: it is never noted down with the others.
Object.assign(contentGaps, { record: () => undefined });
const [held] = await sql`SELECT current_setting('transaction_read_only') AS read_only`;
if (held?.read_only !== 'on') throw new Error('This database can be written to: the daily player does not start');
// The transaction above is ours; this is the login itself. On production only the one that may not write is taken.
const [may] = await sql`SELECT coalesce(bool_or(has_table_privilege(c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE')), false) AS write FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('public', 'harness') AND c.relkind IN ('r', 'p')`;
if (may?.write !== false) throw new Error('This login may write: the daily player takes only the read-only one');

const started = Date.now();
const seconds = () => `${((Date.now() - started) / 1000).toFixed(0)}s`;
if (arg('names') !== 'off') await loadNames();
console.log(seconds(), 'names loaded');
const outcome = await playAll(games, ctx, {
  known: listFrom('known'),
  onLine(line, faults) {
    appendFileSync(join(out, 'lines.jsonl'), jsonl([line]));
    if (faults.length) appendFileSync(join(out, 'faults.jsonl'), jsonl(faults));
    console.log(seconds(), line.game, line.day ?? '', line.unit, `played ${line.played}, right ${line.right}, faults ${line.faults}`);
  },
});
console.log(seconds(), finish(outcome), `(memory ${(process.memoryUsage.rss() / 1024 ** 3).toFixed(1)} GB)`);
await disconnectDb();
process.exit(0);
