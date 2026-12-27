/**
 * The daily player: plays every Play page game with the stored content, as a player would, and writes down what went
 * wrong. Reads only: it refuses to start on a database it could write to.
 *   DB_READ_ONLY=on DATABASE_URL=… npx tsx scripts/daily-player/run.ts --out <folder> [--games a,b] [--days 30] [--sample 20] [--known <file.json>]
 *   --units a,b plays only these pieces of a game; --names off leaves the footballers' name lists out (typed games need them)
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

Object.assign(process.env, { DB_READ_ONLY: 'on', DB_POOL_MAX: process.env.DB_POOL_MAX ?? '2', DB_ACQUIRE_TIMEOUT_MS: '10000', DB_QUEUE_LIMIT: '500' });
delete process.env.REDIS_URL;
const arg = (name: string): string | undefined => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? undefined : process.argv[i + 1]; };
const out = arg('out');
if (!out) throw new Error('--out <folder> is needed');
mkdirSync(out, { recursive: true });

const { sql, disconnectDb } = await import('../../src/db/index.js');
const { contentGaps } = await import('../../src/modules/content-gaps/content-gaps.recorder.js');
const { loadNames } = await import('../../src/modules/daily-player/daily-player.names.js');
const { DAILY_PLAYERS } = await import('../../src/modules/daily-player/daily-player.games.js');
const { contextFor, playAll } = await import('../../src/modules/daily-player/daily-player.run.js');
const { report } = await import('../../src/modules/daily-player/daily-player.report.js');

// A refused answer of the daily player is not a player's: it is never noted down with the others.
Object.assign(contentGaps, { record: () => undefined });
const [held] = await sql`SELECT current_setting('transaction_read_only') AS read_only`;
if (held?.read_only !== 'on') throw new Error('This database can be written to: the daily player does not start');

const started = Date.now();
const seconds = () => `${((Date.now() - started) / 1000).toFixed(0)}s`;
if (arg('names') !== 'off') await loadNames();
console.log(seconds(), 'names loaded');
const wanted = arg('games')?.split(',');
const onlyUnits = arg('units')?.split(',');
const known = arg('known') && existsSync(arg('known')!) ? JSON.parse(readFileSync(arg('known')!, 'utf8')) : [];
const ctx = contextFor(new Date(arg('now') ?? Date.now()), { days: Number(arg('days') ?? 30), sample: Number(arg('sample') ?? 20) });
const file = (name: string) => join(out, name);
// Until the last line below nothing here is a result: a run that is stopped half way says so.
writeFileSync(file('says'), '');
writeFileSync(file('report.md'), '# Not finished\n\nThe daily player was stopped before the end. What is missing here was not played.\n');
writeFileSync(file('lines.jsonl'), '');
writeFileSync(file('faults.jsonl'), '');
const outcome = await playAll(DAILY_PLAYERS.filter((p) => !wanted || wanted.includes(p.id)).map((p) => (onlyUnits ? { ...p, units: async (c) => (await p.units(c)).filter((u) => onlyUnits.includes(u.id)) } : p)), ctx, {
  known,
  onLine(line, faults) {
    appendFileSync(file('lines.jsonl'), `${JSON.stringify(line)}\n`);
    if (faults.length) appendFileSync(file('faults.jsonl'), faults.map((f) => `${JSON.stringify(f)}\n`).join(''));
    console.log(seconds(), line.game, line.day ?? '', line.unit, `played ${line.played}, right ${line.right}, faults ${line.faults}`);
  },
});
const { text, says } = report(outcome);
writeFileSync(file('report.md'), text);
writeFileSync(file('says'), says);
writeFileSync(file('once.jsonl'), outcome.once.map((f) => `${JSON.stringify(f)}\n`).join(''));
console.log(seconds(), says, `(memory ${(process.memoryUsage.rss() / 1024 ** 3).toFixed(1)} GB)`);
await disconnectDb();
process.exit(0);
