/**
 * Puts bank questions that are judged good (content_quality) and agreed by two checkers of different makers
 * (content_checks) into Kick Off. Dry run unless --write: a dry run does the same work and takes it back.
 *
 *   npx tsx scripts/kickoff-bank-add.ts --target local|staging|production --run 20261224-first [--max 40] [--write]
 *   npx tsx scripts/kickoff-bank-add.ts --target … --run 20261224-numbers --numbers <numbers.json> [--write]
 *   npx tsx scripts/kickoff-bank-add.ts --target … --run 20261224-first --undo [--write]
 *
 * --numbers: number questions written outside instead, from the private store: {game, items: [{item_id, difficulty,
 * fingerprint, payload}]}. Their judgements and checks are loaded before, as the bank's are.
 *
 * --max: at most so many in one category. All in one transaction, so it is there whole or not at all. Prints category
 * names and counts, never a question. A dry run takes the same locks: edits in HQ, a show or a league save wait those
 * seconds, so not while a show is on. --undo is for good: what it switches off comes back only by hand in HQ.
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import postgres from 'postgres';
import { z } from 'zod';
import { resolvePistasSeedTarget, SEED_TARGETS, type PistasSeedTarget } from '../src/modules/pistas/pistas.seed.js';

// Strict: a mistyped or unfinished option must not become another load than the one meant.
const { values } = parseArgs({ options: { target: { type: 'string' }, run: { type: 'string' }, max: { type: 'string' }, numbers: { type: 'string' }, undo: { type: 'boolean' }, write: { type: 'boolean' } } });
const arg = (name: 'target' | 'run' | 'max' | 'numbers') => values[name];
const write = values.write === true;
if (values.undo && (values.numbers !== undefined || values.max !== undefined)) throw new Error('--undo takes only --run');
const wanted = arg('target') as PistasSeedTarget;
if (!SEED_TARGETS.includes(wanted)) throw new Error('--target must be local, staging or production');
const target = resolvePistasSeedTarget(process.env.DATABASE_URL, wanted);
const max = arg('max') === undefined ? 300 : Number(arg('max'));
if (!Number.isInteger(max) || max < 1) throw new Error('--max must be a whole number above 0');

const sql = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false, connect_timeout: 15, onnotice: () => undefined, ssl: target.kind === 'local' ? false : 'require' });
const { addFromBank, addNumbers, BANK_ADD_RUN, takeBack } = await import('../src/modules/harness/harness.bank-add.js');
const run = arg('run') ?? '';
if (!BANK_ADD_RUN.test(run)) throw new Error('--run must look like 20261224-first');

const file = arg('numbers');
const numbers = file === undefined ? null : z.object({
  game: z.literal('zone_match'),
  items: z.array(z.object({ item_id: z.string().regex(/^zs-[0-9a-f]{16}$/), difficulty: z.enum(['easy', 'medium', 'hard']), fingerprint: z.string().min(8).max(64), payload: z.record(z.unknown()) }).strict()).min(1),
}).strict().refine((f) => new Set(f.items.map((i) => i.item_id)).size === f.items.length && new Set(f.items.map((i) => i.fingerprint)).size === f.items.length, 'a question is in the file twice').parse(JSON.parse(readFileSync(file, 'utf8'))).items;

class DryRun extends Error {}
/** The work in a transaction; a dry run rolls it back and still returns what it did. */
async function inTx<T>(work: (tx: typeof sql) => Promise<T>): Promise<T> {
  let out: T | undefined;
  await sql.begin(async (t) => {
    const tx = t as unknown as typeof sql;
    await tx`SET LOCAL statement_timeout = '60s'`;
    await tx`SET LOCAL idle_in_transaction_session_timeout = '120s'`;
    await tx`SET LOCAL lock_timeout = '10s'`;
    out = await work(tx);
    if (!write) throw new DryRun();
  }).catch((e: unknown) => { if (!(e instanceof DryRun)) throw e; });
  return out as T;
}

try {
  if (values.undo) console.log({ target: target.kind, run, switchedOff: await inTx((tx) => takeBack(tx, run)) });
  else {
    const started = Date.now();
    const { categories, notThere, ...had } = await inTx(async (tx) => (numbers ? addNumbers(tx, { run, items: numbers, max }) : addFromBank(tx, { run, max })));
    const total: Record<string, number> = { added: 0, inOtherCategories: notThere, ...had };
    for (const r of categories) {
      total.added! += r.added;
      for (const [why, n] of Object.entries(r.left)) total[why] = (total[why] ?? 0) + n;
      console.log(`${r.category}: ${r.before} + ${r.added}${Object.keys(r.left).length ? `  left out ${JSON.stringify(r.left)}` : ''}`);
    }
    console.log({ target: target.kind, run, seconds: Math.round((Date.now() - started) / 1000) });
    console.log(total);
  }
  if (!write) console.log('Dry run: nothing changed. Add --write.');
} finally {
  await sql.end();
}
