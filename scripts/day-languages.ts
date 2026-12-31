/**
 * Languages missing in days of Football Clues, Último and Minuto that are stored already. One command, run twice:
 *
 *   npx tsx scripts/day-languages.ts --target local|staging|production                      shows where each day stands
 *   npx tsx scripts/day-languages.ts --target … --write --journal <new file.json>            does the next step
 *   npx tsx scripts/day-languages.ts --target … --undo <journal.json> [--write]              puts the old days back
 *
 * The next step is: order the missing translations as normal HQ jobs (the Localizer writes, the Locale Checker reads),
 * or, for a day whose rounds are all back, put the texts in. Only the missing languages are added. Days up to and with
 * tomorrow (Georgia) are never touched, nor a day somebody has played. At most --days days per run (default 20); a day
 * that cannot be filled is named with the reason and takes nobody's place.
 * Prints days, languages and counts, never a text.
 */
import 'dotenv/config';
import { closeSync, fsyncSync, openSync, readFileSync, writeSync } from 'node:fs';
import postgres from 'postgres';
import { daysWithGaps, fillStates, firstOpenDay, isStuck, LANGUAGE_GAMES, orderFills, putDay, type StoredDay } from '../src/modules/harness/harness.days.languages.js';
import { allowedIn, allowWordsOfRun } from '../src/modules/questions/check-words.js';
import { resolvePistasSeedTarget as resolveSeedTarget, SEED_TARGETS, type PistasSeedTarget as SeedTarget } from '../src/modules/pistas/pistas.seed.js';

interface Journal { target: string; at: string; days: Array<{ before: StoredDay; version: number }> }

function argsOf(argv: string[]) {
  const args = { write: false, target: undefined as SeedTarget | undefined, journal: '', undo: '', days: 20 };
  for (let i = 0; i < argv.length; i++) {
    const [name, value] = [argv[i], argv[i + 1]];
    if (name === '--write') { args.write = true; continue; }
    if (!value || value.startsWith('--')) throw new Error(`${name} needs a value`);
    if (name === '--target' && SEED_TARGETS.includes(value as SeedTarget)) args.target = value as SeedTarget;
    else if (name === '--journal') args.journal = value;
    else if (name === '--undo') args.undo = value;
    else if (name === '--days' && /^[1-9]\d?$/.test(value)) args.days = Number(value);
    else throw new Error(`Unknown argument ${name} ${value}`);
    i++;
  }
  return args;
}

/** A new file, safely on disk before anything is written to the database. */
function saveJournal(path: string, journal: Journal): void {
  const file = openSync(path, 'wx', 0o600);
  writeSync(file, JSON.stringify(journal));
  fsyncSync(file);
  closeSync(file);
}

async function main(): Promise<void> {
  const args = argsOf(process.argv.slice(2));
  const target = resolveSeedTarget(process.env.DATABASE_URL, args.target);
  const from = firstOpenDay();
  const sql = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false, connect_timeout: 15, onnotice: () => undefined, ssl: target.kind === 'local' ? false : 'require' });
  console.log(`[days] database: ${target.label}; days from ${from} on`);
  try {
    if (args.undo) {
      const journal = JSON.parse(readFileSync(args.undo, 'utf8')) as Journal;
      if (journal.target !== target.kind) throw new Error(`this journal is of ${journal.target}`);
      for (const { before, version } of journal.days) {
        if (!LANGUAGE_GAMES.includes(before.game)) throw new Error('not a journal of this script');
        if (before.day < firstOpenDay()) { console.log(`  ${before.game} ${before.day}  kept: players may be in it`); continue; }
        // A day the run never wrote, or that changed since, is left and named; the others are put back.
        const refused = args.write ? await sql.begin((tx) => putDay(tx as never, before, version)).then(() => '', (err: Error) => err.message) : '';
        console.log(`  ${before.game} ${before.day}  ${refused ? `kept: ${refused}` : `v${version} -> v${before.contentVersion} ${args.write ? 'put back' : 'would be put back'}`}`);
      }
      return;
    }
    allowWordsOfRun(await allowedIn(sql));
    const all = await daysWithGaps(sql as never, from);
    const states = await fillStates(sql as never, all, args.days);
    for (const s of states) {
      const where = isStuck(s) ? 'CANNOT BE FILLED' : s.parts ? 'all translated, to put in' : [s.toOrder.length ? `${s.toOrder.length} rounds to order` : '', s.waiting ? `${s.waiting} rounds being translated` : ''].filter(Boolean).join(', ');
      console.log(`  ${s.day.game.padEnd(7)} ${s.day.day}  lacks ${s.missing.join(', ')}: ${[where, ...s.problems].filter(Boolean).join('; ')}`);
    }
    const ready = states.filter((s) => s.parts);
    const toOrder = states.reduce((n, s) => n + s.toOrder.length, 0);
    console.log(`[days] ${all.length} days with a gap; ${toOrder} rounds to order, ${ready.length} days to put in, ${states.filter(isStuck).length} cannot be filled${args.write ? '' : ' (dry run: nothing written; add --write)'}`);
    if (!args.write) return;
    if (ready.length) {
      if (!args.journal) throw new Error('--journal <new file.json> is needed to put days in');
      // Worked out and checked first, in a transaction that is rolled back: the journal then holds the versions to come.
      const days: Journal['days'] = [];
      for (const s of ready) {
        const next = { ...s.day, parts: s.parts! };
        let version = 0;
        await sql.begin(async (tx) => { version = await putDay(tx as never, next, s.day.contentVersion); throw new Error('try only'); })
          .catch((err: Error) => { if (err.message !== 'try only') { console.log(`  ${s.day.game} ${s.day.day}  refused: ${err.message}`); version = 0; } });
        if (version) days.push({ before: s.day, version });
      }
      saveJournal(args.journal, { target: target.kind, at: new Date().toISOString(), days });
      let written = 0;
      for (const d of days) {
        const s = ready.find((x) => x.day === d.before)!;
        const refused = await sql.begin((tx) => putDay(tx as never, { ...s.day, parts: s.parts! }, s.day.contentVersion)).then(() => '', (err: Error) => err.message);
        if (!refused) written += 1;
        console.log(`  ${s.day.game} ${s.day.day}  ${refused ? `left: ${refused}` : `written, v${s.day.contentVersion} -> v${d.version}`}`);
      }
      console.log(`[days] ${written} of ${days.length} days written; undo: --undo ${args.journal}`);
    }
    const ordered = await orderFills(sql as never, states);
    if (ordered) console.log(`[days] ${ordered} rounds ordered; run this again when HQ has worked them off`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((error: unknown) => {
  console.error(`[days] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
