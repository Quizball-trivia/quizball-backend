/**
 * Swaps the Minesweeper mines nobody would open (a World Cup squad among men of other countries) in days that are stored already.
 * The claims, the twelve who fit and the places on the boards stay. It only reads the database: the day files it writes are looked
 * at, and loaded with `npm run buscaminas:seed -- <dir> --target ...` (those files are whole, so the seed can load them).
 *
 *   npx tsx scripts/buscaminas-better-mines.ts --from 2027-01-10 --to 2027-02-22 --out <private dir>
 *
 * Writes <out>/days/*.json and <out>/before/*.json (every stored day, new and as it was: the seed wants the whole calendar, and
 * `before` is the way back) and <out>/swaps.json (what went out and what came in). Never into this repository: they hold answers.
 *
 * Load the files only into the database they were read from. The day maker takes the mines of the days a person loaded for checked
 * facts, so check every pair of swaps.json against a source first.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { sql } from '../src/db/index.js';
import { daysWithTemptingMines, storedDays } from '../src/modules/harness/harness.days.mines.js';
import { releaseDay } from '../src/modules/buscaminas/buscaminas.days.js';

const opt = (name: string): string => {
  const value = process.argv[process.argv.indexOf(name) + 1];
  if (!process.argv.includes(name) || !value) throw new Error(`${name} is missing`);
  return value;
};
const [from, to, out] = [opt('--from'), opt('--to'), resolve(opt('--out'))];
if (![from, to].every((d) => /^\d{4}-\d\d-\d\d$/.test(d))) throw new Error('--from and --to are days like 2027-01-10');
if (from <= releaseDay()) throw new Error('only days nobody has played yet');
if (!relative(process.cwd(), out).startsWith('..')) throw new Error('the files hold answers: --out has to lie outside this repository');
if (existsSync(out)) throw new Error('--out exists already: its way back would be lost');

try {
  const { all, made } = await sql.begin('READ ONLY', async (tx) => {
    await tx`SET LOCAL statement_timeout = '60s'`;
    return { all: await storedDays(tx as never, '2000-01-01', '2999-01-01'), made: await daysWithTemptingMines(tx as never, await storedDays(tx as never, from, to), releaseDay()) };
  });
  const changed = new Map(made.filter((d) => d.swaps.length > 0).map((d) => [d.row.day, d]));
  for (const dir of ['days', 'before']) mkdirSync(join(out, dir), { recursive: true });
  for (const day of all) {
    writeFileSync(join(out, 'days', `${day.day}.json`), JSON.stringify(changed.get(day.day)?.row ?? day));
    writeFileSync(join(out, 'before', `${day.day}.json`), JSON.stringify(day));
  }
  writeFileSync(join(out, 'swaps.json'), JSON.stringify([...changed.values()].map((d) => ({ day: d.row.day, swaps: d.swaps })), null, 1));
  console.log(`Minesweeper, read from ${new URL(process.env.DATABASE_URL!).username}: ${made.length} days read, ${changed.size} changed, ${[...changed.values()].reduce((n, d) => n + d.swaps.length, 0)} boards got better mines; written to ${out}`);
} finally {
  await sql.end({ timeout: 5 });
}
