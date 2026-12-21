/**
 * Old Guard, the one-time cutover snapshot (src/modules/top-fan/old-guard.ts): every member at legacy level 20 or more
 * at the Season 3 cutover gets the Old Guard badge (and its title). The snapshot IS the cutover: the first --apply pins
 * the database's own clock as the cutover and freezes everyone's legacy XP and eligibility in the same statement, then
 * prints the pinned instant. No past instant is accepted. Later runs (resume, rerun) read only the frozen values.
 * Before the freeze a dry run is a PREVIEW from live XP. Dry run by default (nothing written). Needs
 * SEASON3_BADGES_ENABLED shadow or on for --apply.
 * --cutover <instant> is only a guard: --apply is refused unless the database clock is within --guard-minutes
 * (default 15) of it. It is never stored. If SEASON3_LEGACY_SNAPSHOT_UNTIL is set and differs from the pinned (or,
 * before the freeze, the current) instant by more than the guard, the output warns loudly.
 *
 * Usage:
 *   npx tsx scripts/old-guard-snapshot.ts [--apply] [--cutover 2026-12-15T00:00:00Z] [--guard-minutes 15]
 */
import { sql } from '../src/db/index.js';
import { config } from '../src/core/config.js';
import { CUTOVER_GUARD_MINUTES, OLD_GUARD_LEVEL, OldGuardRefused, runOldGuardSnapshot, xpToReachLevel } from '../src/modules/top-fan/old-guard.js';

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const APPLY = process.argv.includes('--apply');

async function main(): Promise<void> {
  const raw = arg('--cutover');
  if (raw !== undefined && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(raw)) {
    throw new Error('--cutover must be an ISO instant with a zone, e.g. 2026-12-15T00:00:00Z');
  }
  const guardMinutes = arg('--guard-minutes') !== undefined ? Number(arg('--guard-minutes')) : CUTOVER_GUARD_MINUTES;
  const plannedCutover = raw ? new Date(raw) : undefined;
  const report = await runOldGuardSnapshot({ apply: APPLY, plannedCutover, guardMinutes });
  console.log(`Old Guard: level ≥ ${OLD_GUARD_LEVEL} (${xpToReachLevel(OLD_GUARD_LEVEL)} legacy XP) · badges ${config.SEASON3_BADGES_ENABLED} · database clock ${report.dbNow}`);
  if (report.preview) console.log('  PREVIEW from live XP now (nothing is frozen yet; the snapshot is taken by --apply, at the instant it runs)');
  else if (report.frozenNow > 0 || report.cutover) console.log(`  cutover PINNED at ${report.cutover}${report.frozenNow > 0 ? ` by this run (${report.frozenNow} members frozen)` : ' (earlier run)'}`);
  console.log(`  qualifying ${report.qualifying} ${JSON.stringify(report.levels)} · granted before ${report.alreadyGranted} · granted now ${report.granted} · skipped ${report.skipped}`);
  const instant = new Date(report.cutover ?? report.dbNow);
  const until = config.SEASON3_LEGACY_SNAPSHOT_UNTIL ? new Date(config.SEASON3_LEGACY_SNAPSHOT_UNTIL) : null;
  if (until && Math.abs(until.getTime() - instant.getTime()) > guardMinutes * 60_000) {
    console.warn(`\n!!! WARNING: SEASON3_LEGACY_SNAPSHOT_UNTIL is ${until.toISOString()}, ${Math.round(Math.abs(until.getTime() - instant.getTime()) / 60_000)} minutes from the ${report.cutover ? 'pinned Old Guard cutover' : 'current instant'} ${instant.toISOString()} (guard ${guardMinutes} minutes). !!!\n`);
  }
  if (plannedCutover && report.cutover && !report.frozenNow) {
    const off = Math.abs(plannedCutover.getTime() - instant.getTime());
    if (off > guardMinutes * 60_000) console.warn(`Note: the cutover was pinned at ${report.cutover}, not near --cutover ${plannedCutover.toISOString()}; the pin stands.`);
  }
  console.log(APPLY ? 'Written.' : 'Dry run (nothing written).');
}

main()
  .catch((error) => {
    if (error instanceof OldGuardRefused) {
      console.error(`Refused (${error.reason}): ${error.message}`);
      process.exitCode = 2;
      return;
    }
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => sql.end());
