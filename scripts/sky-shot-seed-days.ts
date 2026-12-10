/**
 * Builds and stores the next Sky Shot days (sky_shot_days), after the last stored one. Dry run unless --write.
 *
 *   npx tsx scripts/sky-shot-seed-days.ts --target local|staging|production [--days 30] [--write]
 *
 * Prompts come from the active football-grid judge's fact sets, answers from the newest footballer release (both must
 * already be in the target database). Stored days are never changed. Prints counts only, never a name.
 */
import 'dotenv/config';
import postgres from 'postgres';
import { resolvePistasSeedTarget, SEED_TARGETS, type PistasSeedTarget } from '../src/modules/pistas/pistas.seed.js';
import { buildDays } from '../src/modules/sky-shot/sky-shot.seed.js';

function parseArgs(argv: string[]) {
  const args: { target?: PistasSeedTarget; days: number; write: boolean } = { days: 30, write: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => (arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[++i]);
    if (arg === '--write') args.write = true;
    else if (arg.startsWith('--days')) {
      args.days = Number(value());
      if (!Number.isInteger(args.days) || args.days < 1 || args.days > 365) throw new Error('--days must be 1 to 365');
    } else if (arg.startsWith('--target')) {
      const target = value();
      if (!SEED_TARGETS.includes(target as PistasSeedTarget)) throw new Error('--target must be local, staging or production');
      args.target = target as PistasSeedTarget;
    } else throw new Error(`Unknown argument ${arg}`);
  }
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const target = resolvePistasSeedTarget(process.env.DATABASE_URL, args.target);
  const sql = postgres(process.env.DATABASE_URL!, {
    max: 1, prepare: false, connect_timeout: 15, onnotice: () => undefined, ssl: target.kind === 'local' ? false : 'require',
  });
  try {
    const outcome = await buildDays(sql, { count: args.days, dryRun: !args.write });
    console.log(`Sky Shot -> ${target.label}: release ${outcome.release}, ${outcome.pool} prompts in the pool, ${outcome.stored} days already stored.`);
    console.log(`${args.write ? 'Written' : 'Dry run (add --write)'}: ${outcome.built} days (${outcome.from} to ${outcome.through}).`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((error: unknown) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
