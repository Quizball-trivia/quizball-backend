/**
 * Season close (docs/season3/BACKEND-COMPLETION-PLAN.md W5), run by hand per environment. DRY RUN by default: prints
 * the placed peaks per tier and what would be granted, writes nothing.
 *
 *   npx tsx scripts/season-close.ts --season 3                     # a closed season: what the close would grant
 *   npx tsx scripts/season-close.ts --season 3 --end-now           # an open season: live preview
 *   npx tsx scripts/season-close.ts --season 3 --end-now --apply   # close it, drain, snapshot, grant
 *   npx tsx scripts/season-close.ts --season 3 --apply [--limit 500] [--wait-seconds 300]   # resume / finish
 *
 * Refuses unless SEASON3_RANKED_GAMES (at least one game), SEASON3_REWARDS_ENABLED, SEASON3_ITEMS_ENABLED and
 * SEASON3_BADGES_ENABLED (shadow or on) are set, the migrations are applied, and the season is closed or named with
 * --end-now. --apply: an open season is closed first (no new rated admissions), admitted matches are drained (the rank
 * reconciler, waiting up to --wait-seconds; refused if any is left), the placed human peaks are frozen once, then each
 * recipient gets the season stamp, a season_tier grant + frame per placed game and the coins by best peak, in one
 * transaction with a receipt per reward. Interrupted: run again, it resumes; finished: run again, it writes nothing.
 * Reads DATABASE_URL (never a :6543 transaction pooler).
 */
import { sql } from '../src/db/index.js';
import { CloseArgsError, parseCloseArgs } from '../src/modules/season-close/season-close.args.js';
import { SeasonCloseRefused, formatReport, runSeasonClose } from '../src/modules/season-close/season-close.service.js';

async function main(): Promise<void> {
  if (/:6543\//.test(process.env.DATABASE_URL ?? '')) throw new Error('Use a direct or session connection, not the :6543 transaction pooler');
  const args = parseCloseArgs(process.argv.slice(2));
  const report = await runSeasonClose({
    seasonNumber: args.seasonNumber,
    apply: args.apply,
    endNow: args.endNow,
    ...(args.limit !== undefined ? { limit: args.limit } : {}),
    ...(args.waitSeconds !== undefined ? { waitMs: args.waitSeconds * 1000 } : {}),
    log: (line) => console.log(line),
  });
  console.log(formatReport(report));
  if (report.mode === 'apply' && !report.completed) console.log('Not finished: run the same command again to resume.');
}

main()
  .catch((error) => {
    if (error instanceof SeasonCloseRefused || error instanceof CloseArgsError) {
      console.error(error.message);
      process.exitCode = 2;
    } else {
      console.error(error);
      process.exitCode = 1;
    }
  })
  .finally(() => sql.end());
