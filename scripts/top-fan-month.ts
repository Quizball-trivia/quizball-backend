/**
 * Top Fan, the monthly writer (docs/season3/SIMULATION-TOP-FAN.md §0 + owner decisions 2026-11-30; rule and quotes in
 * src/modules/top-fan/top-fan.rules.ts). Run by hand once a month has frozen (the 2nd at 06:00 UTC of the next month).
 * Dry run by default: the standings are read and printed, nothing is written. --apply freezes the month ONCE, from one
 * snapshot, with a month-level marker and the activation roster stored in the same transaction, then grants every
 * qualifier's title (and the stadium that depends on it) in their own transaction. A second run on the same month
 * waits for nothing: it is refused while another is freezing, and once the month is frozen it resumes from the stored
 * receipts without reading the month again. Needs SEASON3_BADGES_ENABLED shadow or on for --apply.
 * A game counts only from its recorded activation and competition mode (--activate, dry run by default; never changed
 * once a month with that game was frozen). Modes, as the doc names them: replayable (fan day: 3+ finishes; ties: capped
 * finishes), once_a_day (fan day: the live puzzle finished; ties: solved days), both (fan day: either rule; ties:
 * capped finishes). Games with finishes but no activation are listed as not_activated and never frozen. A game
 * activated after its month was frozen is NOT frozen for that month (listed as "activated after the month was frozen").
 *
 * Usage:
 *   npx tsx scripts/top-fan-month.ts --month 2026-12 [--game zone_match] [--apply] [--verbose]
 *   npx tsx scripts/top-fan-month.ts --activate zone_match --from 2026-12-01 --mode replayable [--note "S3 launch"] [--apply]
 * (--game limits the report and the grants; the freeze always covers the whole month.)
 */
import { sql } from '../src/db/index.js';
import { config } from '../src/core/config.js';
import { TopFanRefused, recordActivation, runTopFanMonth } from '../src/modules/top-fan/top-fan.service.js';

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const APPLY = process.argv.includes('--apply');
const VERBOSE = process.argv.includes('--verbose');

async function main(): Promise<void> {
  const activate = arg('--activate');
  if (activate) {
    const from = arg('--from');
    const mode = arg('--mode');
    if (!from || !mode) throw new Error('--from YYYY-MM-DD and --mode replayable|once_a_day|both are required with --activate');
    const r = await recordActivation(activate, from, mode, APPLY, arg('--note'));
    const show = (a: { eligibleFrom: string; mode: string } | null) => (a ? `${a.eligibleFrom} ${a.mode}` : 'none');
    console.log(`${r.game}: activation ${show(r.previous)} → ${show(r.activation)}: ${r.outcome}${APPLY ? '' : ' (dry run, nothing written)'}`);
    return;
  }
  const month = arg('--month');
  if (!month) throw new Error('--month YYYY-MM is required');
  const game = arg('--game');
  const report = await runTopFanMonth({ month, apply: APPLY, games: game ? [game] : undefined });
  console.log(`Top Fan ${report.month}: finishes recorded before ${report.window.cutoff.toISOString()}; titles valid ${report.window.validFrom.toISOString()} → ${report.window.validUntil.toISOString()}`);
  if (report.frozenAt) console.log(`Month frozen at ${report.frozenAt.toISOString()} (stored cohort; the month's finishes are not read again)`);
  console.log(`Badges: ${config.SEASON3_BADGES_ENABLED}${report.badgesMode === 'off' ? ' (--apply refused)' : ''} · items: ${config.SEASON3_ITEMS_ENABLED ? 'on' : 'off (the stadium is handed over by the Earn row later)'}`);
  for (const g of report.groups) {
    if (g.status === 'activated_after_freeze') {
      console.log(`  ${g.game.padEnd(22)} activated after the month was frozen (from ${g.eligibleFrom} ${g.mode}): not frozen for ${report.month}`);
      continue;
    }
    const best = g.nextBest ? ` · next best ${g.nextBest.fanDays} days (#${g.nextBest.position})` : '';
    console.log(`  ${g.game.padEnd(22)} ${g.status.padEnd(14)} players ${String(g.players).padStart(5)} · places ${String(g.places).padStart(3)} · qualifiers ${String(g.qualifiers.length).padStart(3)}${g.cutDays !== null ? ` · cut ${g.cutDays} days` : ''}${best}${g.heldDays ? ` · held days ${g.heldDays}` : ''}${g.eligibleFrom ? ` · from ${g.eligibleFrom}` : ''}${g.mode ? ` · ${g.mode}` : ''}${g.frozenBefore ? ' · frozen earlier' : ''}`);
    if (VERBOSE) for (const q of g.qualifiers) console.log(`      #${q.position} ${q.userId} ${q.fanDays} days · ${q.finishes} finishes · ${q.goodDays} good days`);
  }
  const titles = report.groups.reduce((n, g) => n + g.qualifiers.length, 0);
  console.log(`${APPLY ? `Written (${report.frozenNow} games frozen now)` : 'Dry run (nothing written)'}: ${titles} titles in ${report.groups.filter((g) => g.qualifiers.length > 0).length} games · granted now ${report.granted} · granted before ${report.alreadyGranted} · left owed (no longer an earner) ${report.skipped}`);
}

main()
  .catch((error) => {
    if (error instanceof TopFanRefused) {
      console.error(`Refused (${error.reason}): ${error.message}`);
      process.exitCode = 2;
      return;
    }
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => sql.end());
