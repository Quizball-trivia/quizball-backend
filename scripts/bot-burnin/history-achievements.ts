/**
 * Achievement rows for a batch whose burn-in history is complete, in the state the live service would have left after
 * those matches. Live, possession-completion calls achievements.service evaluateForMatch after every completed match
 * but the forfeit finalizer does not; each evaluation reads the player's whole history so far (forfeits included).
 * Here the same evaluation points are replayed: rows appear at the bot's first completed match, each unlock is dated
 * to and sourced from the evaluation that saw it, progress is what the last evaluation wrote, and updated_at is the
 * last evaluation that changed it. Rollback deletes exactly these rows (unlocks sourced from plan matches, progress
 * rows without an unlock).
 *
 * Burn-in stores no per-answer times, so lightning_counter (a correct answer under 2 s) cannot be read from history.
 * Live, 78% of ranked players with under 10 matches have it, 97% with 10–49 and 99.6% with 50–199 (prod,
 * 2026-12-06). No single per-match chance fits both ends: some players are slow. 15% of bots therefore get an 8%
 * chance per match with a correct answer and the rest 50%, fixed by hashes of the bot and the match; on a real batch's
 * match counts that gives 78.5 / 97.5 / 100 / 100.
 *
 * trophy_collector needs a party-quiz win; bots play none, and the live service writes no row for it outside a party
 * quiz either.
 */
import type { Tx } from '../persistent-bot-roster/db-types.js';

export const HISTORY_ACHIEVEMENTS = [
  'debut_match', 'hat_trick_hero', 'lightning_counter', 'clean_sheet', 'winning_streak', 'multiplayer_master',
] as const;
export const LIGHTNING_SLOW_SHARE_PCT = 15;
export const LIGHTNING_SLOW_PCT = 8;
export const LIGHTNING_FAST_PCT = 50;

/** Every match the batch's bots played is a planned one, and every planned match has only batch bots in it. */
export async function assertHistoryInPlan(tx: Tx, ids: string[], plan: string[]): Promise<void> {
  const [{ outside, strangers }] = await tx<{ outside: number; strangers: number }[]>`
    SELECT
      (SELECT count(*)::int FROM match_players WHERE user_id = ANY(${ids}::uuid[]) AND match_id <> ALL(${plan}::uuid[])) AS outside,
      (SELECT count(*)::int FROM match_players WHERE match_id = ANY(${plan}::uuid[]) AND user_id <> ALL(${ids}::uuid[])) AS strangers`;
  if (outside > 0) throw new Error(`ABORT: ${outside} match seat(s) of batch bots outside the burn-in plan.`);
  if (strangers > 0) throw new Error(`ABORT: ${strangers} seat(s) in planned matches belong to players outside the batch.`);
}

/**
 * @param planMatchIds every match of the batch's burn-in plan. History outside it (a match a resumed run did not
 *   plan, or a third player inside a planned one) would source an unlock rollback cannot attribute, so it aborts the
 *   transaction instead.
 */
export async function writeHistoryAchievementsInTx(
  tx: Tx, userIds: readonly string[], planMatchIds: readonly string[],
): Promise<number> {
  if (userIds.length === 0) return 0;
  const ids = userIds as string[];
  const plan = planMatchIds as string[];
  await assertHistoryInPlan(tx, ids, plan);

  const rows = await tx<{ n: number }[]>`
    WITH m AS (
      SELECT mp.user_id, m.id AS match_id, COALESCE(m.ended_at, m.started_at) AS at,
             COALESCE(m.state_payload->>'winnerDecisionMethod', '') <> 'forfeit' AS evaluated,
             -- A null winner (a drawn shootout) must read as false, not unknown, as the live metrics coalesce it.
             COALESCE(m.winner_user_id = mp.user_id, false) AS won,
             m.winner_user_id IS NULL AND COALESCE(m.state_payload->>'winnerDecisionMethod', '') = 'draw' AS drew,
             mp.correct_answers >= m.total_questions AS perfect,
             COALESCE(m.winner_user_id = mp.user_id, false)
               AND COALESCE(m.state_payload->>'variant', '') <> 'friendly_party_quiz'
               AND NOT EXISTS (SELECT 1 FROM match_players o
                               WHERE o.match_id = m.id AND o.user_id <> mp.user_id AND (o.goals > 0 OR o.penalty_goals > 0))
               AS clean,
             mp.correct_answers > 0
               AND (hashtext(m.id::text || ':' || mp.user_id::text) & 2147483647) % 100
                   < CASE WHEN (hashtext(mp.user_id::text || ':lightning') & 2147483647) % 100 < ${LIGHTNING_SLOW_SHARE_PCT}::int
                          THEN ${LIGHTNING_SLOW_PCT}::int ELSE ${LIGHTNING_FAST_PCT}::int END
               AS lightning
      FROM match_players mp
      JOIN matches m ON m.id = mp.match_id AND m.status = 'completed'
      WHERE mp.user_id = ANY(${ids}::uuid[]) AND m.id = ANY(${plan}::uuid[])
    ),
    o AS (
      -- Everything an evaluation after this match would see: the whole history up to and including it.
      SELECT m.*,
             count(*) FILTER (WHERE won) OVER w AS wins,
             bool_or(perfect) OVER w AS any_perfect,
             bool_or(clean) OVER w AS any_clean,
             bool_or(lightning) OVER w AS any_lightning,
             -- A loss starts a new streak group; a drawn shootout neither extends nor breaks it (getBestWinStreak).
             sum(CASE WHEN won OR drew THEN 0 ELSE 1 END) OVER w AS grp
      FROM m
      WINDOW w AS (PARTITION BY user_id ORDER BY at, match_id ROWS UNBOUNDED PRECEDING)
    ),
    s AS (
      SELECT o.*, count(*) FILTER (WHERE won) OVER (PARTITION BY user_id, grp ORDER BY at, match_id ROWS UNBOUNDED PRECEDING) AS streak
      FROM o
    ),
    e AS (
      -- What each evaluation writes, per achievement: its progress and whether it unlocks.
      SELECT s.user_id, s.match_id, s.at, x.id, x.progress, x.unlocks
      FROM s
      CROSS JOIN LATERAL (VALUES
        ('debut_match', 1, true),
        ('hat_trick_hero', s.any_perfect::int, s.any_perfect),
        ('lightning_counter', s.any_lightning::int, s.any_lightning),
        ('clean_sheet', s.any_clean::int, s.any_clean),
        ('winning_streak', LEAST(5, s.streak)::int, s.streak >= 5),
        ('multiplayer_master', LEAST(10, s.wins)::int, s.wins >= 10)
      ) AS x(id, progress, unlocks)
      WHERE s.evaluated
    ),
    c AS (
      SELECT e.*, progress IS DISTINCT FROM lag(progress) OVER (PARTITION BY user_id, id ORDER BY at, match_id) AS changed
      FROM e
    ),
    unlock AS (
      SELECT DISTINCT ON (user_id, id) user_id, id, match_id, at FROM c WHERE unlocks ORDER BY user_id, id, at, match_id
    ),
    row_state AS (
      SELECT user_id, id, min(at) AS created_at, max(at) FILTER (WHERE changed) AS updated_at,
             (array_agg(progress ORDER BY at DESC, match_id DESC))[1] AS progress
      FROM c GROUP BY user_id, id
    ),
    ins AS (
      INSERT INTO user_achievements (user_id, achievement_id, progress, unlocked_at, source_match_id, created_at, updated_at)
      SELECT r.user_id, r.id, r.progress, u.at, u.match_id, r.created_at, r.updated_at
      FROM row_state r
      LEFT JOIN unlock u ON u.user_id = r.user_id AND u.id = r.id
      ON CONFLICT (user_id, achievement_id) DO NOTHING
      RETURNING 1
    )
    SELECT count(*)::int AS n FROM ins`;
  return rows[0]?.n ?? 0;
}
