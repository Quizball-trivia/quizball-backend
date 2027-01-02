/**
 * Loads the Minuto candidates for the HQ Day Builder (harness.minuto_candidates) from the private content store's
 * candidates file. Dry run unless --write.
 *
 *   npm run minuto:candidates -- --file <candidates.json> --target local|staging|production [--write] [--min-fame N | --all]
 *
 * <candidates.json> is built in the private store (minuto/hq-candidates/build_candidates.py): goals two sources agree
 * on that the launch build never used, each a whole goal (src/modules/minuto/minuto.goal.ts) with the minute official
 * match data gives for it (a goal without one, or with another, is refused). Every goal is validated
 * with the seed's own checks before the database is touched. Goals already published (days or duel pool, now or
 * ever) and goals already loaded are skipped. By default the file's own floor applies (tiers.floor, else the least
 * famous launch goal's fame, tiers.launch_min_fame); --min-fame sets another floor, --all loads every one.
 *
 * Prints counts by difficulty, never a goal or a minute. --target must match DATABASE_URL.
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import postgres from 'postgres';
import { loadCandidates, parseCandidates, type CandidateRow } from '../src/modules/harness/harness.days.minuto.js';
import { resolvePistasSeedTarget as resolveSeedTarget, SEED_TARGETS, type PistasSeedTarget as SeedTarget } from '../src/modules/pistas/pistas.seed.js';
import { stopOnBrokenWords } from '../src/modules/questions/check-words.js';

interface Args { file?: string; write: boolean; target?: SeedTarget; minFame?: number; all: boolean }

function parseArgs(argv: string[]): Args {
  const args: Args = { write: false, all: false };
  const valueOf = (arg: string, name: string, i: number): [string | undefined, number] => (arg === name ? [argv[i + 1], i + 1] : [arg.slice(name.length + 1), i]);
  // "--file --write": the next option is not the file (it would be read as one, and the load would stay a dry run).
  // A file named like an option is still given with "--file=--write".
  const known = new Set(['--write', '--all', '--target', '--file', '--min-fame']);
  const isOption = (v: string | undefined) => v !== undefined && known.has(v.split('=')[0]!);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--write') args.write = true;
    else if (arg === '--all') args.all = true;
    else if (arg === '--target' || arg.startsWith('--target=')) {
      const [value, at] = valueOf(arg, '--target', i);
      i = at;
      if (!value || !SEED_TARGETS.includes(value as SeedTarget)) throw new Error('--target must be local, staging or production');
      args.target = value as SeedTarget;
    } else if (arg === '--file' || arg.startsWith('--file=')) {
      const [value, at] = valueOf(arg, '--file', i);
      i = at;
      if (!value || (arg === '--file' && isOption(value))) throw new Error('--file needs the candidates file');
      args.file = value;
    } else if (arg === '--min-fame' || arg.startsWith('--min-fame=')) {
      const [value, at] = valueOf(arg, '--min-fame', i);
      i = at;
      // An empty or blank operand is no number (Number(' ') would be 0 and silently drop the file's floor).
      const n = value?.trim() ? Number(value) : NaN;
      if (!Number.isFinite(n)) throw new Error('--min-fame needs a number');
      args.minFame = n;
    } else throw new Error(`Unknown argument ${arg}`);
  }
  // The two are alternatives: --all loads every goal, --min-fame sets another floor.
  if (args.all && args.minFame !== undefined) throw new Error('--all and --min-fame are alternatives: give one');
  return args;
}

const byTier = (rows: readonly CandidateRow[]) => ['easy', 'medium', 'hard'].map((t) => `${rows.filter((r) => r.tier === t).length} ${t}`).join(', ');

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  // The host guard runs before any file is read or any connection is opened.
  const target = resolveSeedTarget(process.env.DATABASE_URL, args.target);
  if (!args.file) throw new Error('--file <candidates.json> is required');
  let raw: unknown;
  // A JSON syntax error quotes the text around it, which may be a minute: report the file only.
  await stopOnBrokenWords(target, args.file);
  try { raw = JSON.parse(readFileSync(resolve(args.file), 'utf8')); } catch { throw new Error(`${args.file}: not valid JSON`); }
  // The file says which goals it means to be used (tiers.floor); older files only knew the launch build's lowest fame.
  const tiers = (raw as { tiers?: { floor?: unknown; launch_min_fame?: unknown } })?.tiers ?? {};
  // The file's own floor, when it is the one used, must be a number: an invalid one refuses the load (it is never read as 0).
  const fileFloor = tiers.floor ?? tiers.launch_min_fame;
  if (!args.all && args.minFame === undefined && fileFloor !== undefined && (typeof fileFloor !== 'number' || !Number.isFinite(fileFloor))) {
    throw new Error('the file\'s tiers.floor is not a number; fix the file or pass --min-fame / --all');
  }
  const floor = args.all ? -Infinity : args.minFame ?? (fileFloor as number | undefined) ?? 0;
  const { rows, belowFloor, badNames } = parseCandidates(raw, { minFame: floor });
  console.log(`[minuto:candidates] database: ${target.label}`);
  console.log(`[minuto:candidates] file: ${rows.length + belowFloor + badNames} valid goals; ${belowFloor} below the fame floor ${args.all ? '(none: --all)' : floor}; ${badNames} left out for a name that is not a plain name, carries the minute, or is a scorer in Latin letters where the language has its own`);

  const sql = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false, connect_timeout: 15, onnotice: () => undefined, ssl: target.kind === 'local' ? false : 'require' });
  try {
    const result = await sql.begin(async (transaction) => {
      const tx = transaction as unknown as postgres.Sql;
      await tx`SET LOCAL lock_timeout = '5s'`;
      await tx`SET LOCAL statement_timeout = '60s'`;
      await tx`SET LOCAL idle_in_transaction_session_timeout = '60s'`;
      const { fresh, published, already, written } = await loadCandidates(tx as never, rows, { write: args.write });
      console.log(`[minuto:candidates] already published (skipped): ${published}; already loaded (kept as they are): ${already}`);
      console.log(`[minuto:candidates] new: ${fresh.length} (${byTier(fresh)})`);
      if (!args.write) return null;
      const [count] = await tx<Array<{ n: number }>>`SELECT count(*)::int AS n FROM harness.minuto_candidates`;
      return { written, fresh: fresh.length, total: count?.n ?? 0 };
    });
    // Said only once the load has committed.
    if (!result) console.log('[minuto:candidates] dry run, nothing written (pass --write)');
    else console.log(`[minuto:candidates] written: ${result.written}${result.written < result.fresh ? ` (${result.fresh - result.written} written by another load meanwhile)` : ''}; the table now holds ${result.total}`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((error: unknown) => {
  console.error(`[minuto:candidates] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
