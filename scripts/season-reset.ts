/**
 * Legacy Kick Off ranked season close: archive the live board under a season number, then reset every real profile —
 * the same service as POST /api/v1/admin/leaderboard/reset (rankedService.resetLeaderboard: one transaction, then
 * the RP changes copied to the archive in small batches, + audit log). For the Season 3 cutover (docs/season3/SEASON3-DEPLOYMENT-PLAYBOOK.md step 7). Dry run by default.
 *
 *   npx tsx scripts/season-reset.ts --season 2 --actor <admin user id>            # dry run: what would be archived
 *   npx tsx scripts/season-reset.ts --season 2 --actor <admin user id> --apply
 *   npx tsx scripts/season-reset.ts --season 2 --actor <admin user id> --archive-changes   # only finish a stopped archive copy
 *
 * Refuses when that season's batch already exists (a season number is used once; an error after the commit — e.g. the
 * audit log — must never lead to a second reset), when the previous season's batch is missing or unfinished, or when
 * the actor is not an admin. Reads DATABASE_URL (never a :6543 transaction pooler).
 */
import { sql, usesTransactionPooler } from '../src/db/index.js';
import { rankedRepo } from '../src/modules/ranked/ranked.repo.js';
import { rankedService } from '../src/modules/ranked/ranked.service.js';

// Strict arguments: --season <n> --actor <uuid> [--apply]; anything else (e.g. "--apply false") is refused.
const argv = process.argv.slice(2);
const values = new Map<string, string>();
let APPLY = false;
let ARCHIVE_ONLY = false;
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i]!;
  if (a === '--apply' && !APPLY) APPLY = true;
  else if (a === '--archive-changes' && !ARCHIVE_ONLY) ARCHIVE_ONLY = true;
  else if ((a === '--season' || a === '--actor') && !values.has(a) && argv[i + 1] && !argv[i + 1]!.startsWith('--')) values.set(a, argv[++i]!);
  else throw new Error(`Unexpected argument ${a}`);
}
const arg = (name: string) => values.get(name);

async function main(): Promise<void> {
  if (usesTransactionPooler(process.env.DATABASE_URL ?? '')) throw new Error('Use a direct or session connection, not the :6543 transaction pooler');
  const season = Number(arg('--season'));
  const actor = arg('--actor') ?? '';
  if (!Number.isInteger(season) || season < 1) throw new Error('--season <n> is required');
  if (!/^[0-9a-f-]{36}$/i.test(actor)) throw new Error('--actor <admin user uuid> is required');

  const [admin] = await sql<Array<{ id: string }>>`SELECT id FROM users WHERE id = ${actor} AND role = 'admin'`;
  if (!admin) throw new Error('--actor is not an admin user');
  if (ARCHIVE_ONLY) {
    if (APPLY) throw new Error('--archive-changes goes without --apply');
    const [done] = await sql<Array<{ id: string }>>`SELECT id FROM ranked_reset_batches WHERE season_number = ${season} AND completed_at IS NOT NULL`;
    if (!done) throw new Error(`Season ${season} has not been reset yet`);
    console.log(`Season ${season}: ${await rankedRepo.archiveRpChanges(done.id)} RP changes copied to the archive`);
    return;
  }
  const batches = await sql<Array<{ season_number: number | null; completed: boolean }>>`
    SELECT season_number, completed_at IS NOT NULL AS completed FROM ranked_reset_batches ORDER BY started_at`;
  console.log('batches:', batches.map((b) => `${b.season_number ?? 'event'}${b.completed ? '' : ' (unfinished)'}`).join(', ') || 'none');
  if (batches.some((b) => b.season_number === season)) throw new Error(`Season ${season} is already archived: nothing to do (never reset twice)`);
  if (season > 1 && !batches.some((b) => b.season_number === season - 1 && b.completed)) throw new Error(`Season ${season - 1} has no completed batch`);
  const [live] = await sql<Array<{ profiles: number; with_rp: number; rp_changes: number }>>`
    SELECT (SELECT count(*)::int FROM ranked_profiles) AS profiles,
           (SELECT count(*)::int FROM ranked_profiles WHERE rp > 0) AS with_rp,
           (SELECT count(*)::int FROM ranked_rp_changes) AS rp_changes`;
  console.log(`live board: ${live!.profiles} profiles (${live!.with_rp} with RP), ${live!.rp_changes} RP changes`);
  // The reset zeroes current_win_streak, the one input of a legacy Classic it destroys: every member it shows as a
  // Winning Streak must be in legacy_badge_snapshot first (scripts/badges/snapshot-legacy.ts --commit).
  const [streak] = await sql<Array<{ missing: number }>>`
    SELECT count(*)::int AS missing FROM ranked_profiles rp
    JOIN users u ON u.id = rp.user_id AND NOT (u.is_guest OR u.is_ai OR u.partner_slug IS NOT NULL OR u.is_deleted)
    WHERE rp.current_win_streak >= 5
      AND NOT EXISTS (SELECT 1 FROM legacy_badge_snapshot s WHERE s.user_id = rp.user_id AND s.achievement_id = 'winning_streak')`;
  console.log(`Winning Streak members not yet in the Classics snapshot: ${streak!.missing}`);
  if (streak!.missing > 0) throw new Error('Run scripts/badges/snapshot-legacy.ts --commit first (reconcile missing 0), then reset');
  if (!APPLY) {
    console.log(`dry run: would archive and reset as Season ${season} (add --apply)`);
    return;
  }
  const started = Date.now();
  const result = await rankedService.resetLeaderboard({ actorId: actor, seasonNumber: season, notes: `Season ${season} final standings (Season 3 cutover)` });
  console.log(`Season ${season} archived in ${((Date.now() - started) / 1000).toFixed(1)} s:`, JSON.stringify(result));
  if (result.rpChangesArchived === null) throw new Error('The reset is done; only the archive copy stopped. Run again with --archive-changes instead of --apply');
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => sql.end({ timeout: 5 }));
