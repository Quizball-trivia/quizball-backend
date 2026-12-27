/**
 * Makes stored days of a daily game again with today's maker, before anybody has played them. Today and tomorrow (Georgia time)
 * never change. Games: shared-player, conexiones, buscaminas, football-race; tenable keeps its lists and changes their order.
 *
 *   npx tsx scripts/remake-days.ts plan  --game shared-player --from 2027-03-03 --to 2027-04-01 --plan <private file> --target local|staging|production
 *   npx tsx scripts/remake-days.ts judge --plan <file> --target … [--write]
 *   npx tsx scripts/remake-days.ts load  --plan <file> --target … [--limit 5] [--write]
 *   npx tsx scripts/remake-days.ts undo  --plan <file> --target … [--write]
 *
 * football-race, codenames and draft: only the days that are bad, listed nearest first, each with one to take its place. HQ
 * does the same by itself every half hour (harness.days.readers.ts). --judged: what the Day Judge said of the Codenames boards when he
 * was asked outside HQ, as {day: {language: {why, words}}}. A day HQ replaced has no file: it is undone by its name in harness.replaced_days.
 *
 *   npx tsx scripts/remake-days.ts plan  --bad --game codenames --from … --to … --plan <private file> [--judged <private file>] --target …
 *   npx tsx scripts/remake-days.ts undo  --plan-id reader:… --game codenames --target … [--write]
 *
 * plan only reads: it writes the file, and prints numbers before and after and five days to look at. judge hands the new days to
 * the Day Judge, ten at a time: run it again until every day has been read (tenable and football-race need none). load puts in the
 * days he passed; run it again for the rest. A day he sent back is planned again, without what he did not like. The old days stay
 * in harness.replaced_days. The plan holds answers: never keep it in this repository, and use it only on the database it was made from.
 */
import 'dotenv/config';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePistasSeedTarget, SEED_TARGETS, type PistasSeedTarget } from '../src/modules/pistas/pistas.seed.js';

const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
const need = (name: string): string => { const v = arg(name); if (!v || v.startsWith('--')) throw new Error(`--${name} is missing`); return v; };
const wanted = need('target') as PistasSeedTarget;
if (!SEED_TARGETS.includes(wanted)) throw new Error('--target must be local, staging or production');
const target = resolvePistasSeedTarget(process.env.DATABASE_URL, wanted);
const planId = process.argv[2] === 'undo' ? arg('plan-id') : undefined;
const file = planId ? '' : resolve(need('plan'));
if (file.startsWith(resolve(dirname(fileURLToPath(import.meta.url)), '..') + sep)) throw new Error('the plan holds answers: --plan has to lie outside this repository');
const what = process.argv[2];
const write = process.argv.includes('--write');

const { sql } = await import('../src/db/index.js');
const { judgeDays, loadDays, planDays, REMADE_GAMES, undoPlan } = await import('../src/modules/harness/harness.days.remake.js');
const { planBadDays, READ_GAMES } = await import('../src/modules/harness/harness.days.readers.js');
const { numbersOf } = await import('../src/modules/harness/harness.days.remake-numbers.js');
type Plan = Awaited<ReturnType<typeof planDays>>['plan'];

const save = (plan: Plan) => { writeFileSync(`${file}.new`, JSON.stringify({ target: target.kind, plan })); renameSync(`${file}.new`, file); };
const open = (): Plan => {
  const kept = JSON.parse(readFileSync(file, 'utf8')) as { target: string; plan: Plan };
  if (kept.target !== target.kind) throw new Error(`This plan was made from ${kept.target}`);
  return kept.plan;
};
const cut = (s: string) => (s.length > 150 ? `${s.slice(0, 149)}…` : s);
const tally = (words: readonly string[]) => Object.fromEntries([...new Set(words)].map((w) => [w, words.filter((x) => x === w).length]));

try {
  if (what === 'plan' && process.argv.includes('--bad')) {
    if (existsSync(file)) throw new Error(`${file} exists already: a plan that was loaded is its own way back`);
    const game = READ_GAMES.find((g) => g === need('game'));
    if (!game) throw new Error(`--game must be one of ${READ_GAMES.join(', ')}`);
    const judged = arg('judged');
    const { plan, bad, read, skipped } = await planBadDays(game, { from: need('from'), to: need('to'), ...(judged && { judged: JSON.parse(readFileSync(judged, 'utf8')) }) });
    save(plan);
    for (const b of bad) {
      console.log(`${b.day}${skipped.has(b.day) ? ` (stays: ${skipped.get(b.day)})` : plan.left.includes(b.day) ? ' (nothing better could be made)' : ''}`);
      for (const f of b.faults) console.log(`    ${f.part}: ${f.why}`);
    }
    console.log(`\n${plan.id} (${target.kind}): ${bad.length} of ${read} days are bad, ${plan.days.length} would change${plan.left.length ? `, ${plan.left.length} could not be made` : ''}. Nothing was changed. The plan is in ${file}`);
  } else if (what === 'plan') {
    if (existsSync(file)) throw new Error(`${file} exists already: a plan that was loaded is its own way back`);
    const game = REMADE_GAMES.find((g) => g === need('game'));
    if (!game) throw new Error(`--game must be one of ${REMADE_GAMES.join(', ')}`);
    const { plan, skipped } = await planDays(game, { from: need('from'), to: need('to'), again: process.argv.includes('--again') });
    save(plan);
    const { before, after } = await numbersOf(plan);
    console.log(`${plan.id} (${target.kind}): ${plan.days.length} days would change, ${plan.left.length} could not be made${plan.left.length ? ` (${plan.left.join(', ')})` : ''}, ${skipped.size} left out`);
    for (const [day, why] of skipped) console.log(`  left out ${day}: ${why}`);
    console.table(Object.fromEntries(Object.keys(after).map((k) => [k, { before: before[k], after: after[k] }])));
    const step = Math.max(1, Math.floor(plan.days.length / 5));
    for (const d of plan.days.filter((_, i) => i % step === 0).slice(0, 5)) {
      console.log(`\n${d.day}\n  before:`);
      for (const i of d.items.before) console.log(`    ${cut(i.text)}`);
      console.log('  after:');
      for (const i of d.items.after) console.log(`    ${cut(i.text)}`);
    }
    console.log(`\nNothing was changed. The plan is in ${file}`);
  } else if (what === 'judge') {
    const plan = open();
    console.log(tally(plan.days.map((d) => d.state)));
    if (!write) console.log('Dry run: add --write to take in answers and hand over the next days.');
    else {
      const said = await judgeDays(plan);
      save(plan);
      console.log(said, tally(plan.days.map((d) => d.state)));
      const back = plan.days.filter((d) => d.state === 'back').map((d) => d.day);
      if (back.length) console.log(`Sent back, to be planned again after the good ones are loaded: ${back.join(', ')}`);
    }
  } else if (what === 'load') {
    const plan = open();
    const limit = process.argv.includes('--limit') ? Number(need('limit')) : 5;
    if (!Number.isInteger(limit) || limit < 1) throw new Error('--limit must be a whole number from 1');
    if (!write) console.log(`Dry run of ${plan.id}:`, tally(plan.days.map((d) => d.state)), plan.game === 'tenable' ? 'all lists change places together.' : `at most ${limit} good days go in per run.`, 'Add --write.');
    else {
      const out = await loadDays(plan, limit);
      for (const o of out) console.log(`${o.day}: ${o.why}`);
      console.log({ changed: out.filter((o) => o.done).length });
    }
  } else if (what === 'undo') {
    const game = planId ? READ_GAMES.find((g) => g === need('game')) : undefined;
    if (planId && !game) throw new Error(`--game must be one of ${READ_GAMES.join(', ')}`);
    const plan = planId ? { game: game!, id: planId } : open();
    const out = await undoPlan(plan.game, plan.id, write);
    for (const o of out) console.log(`${o.day}: ${o.why}`);
    console.log({ [write ? 'putBack' : 'wouldPutBack']: out.filter((o) => o.done).length });
  } else throw new Error('Say what to do: plan, judge, load or undo');
} finally {
  await sql.end({ timeout: 5 });
}
