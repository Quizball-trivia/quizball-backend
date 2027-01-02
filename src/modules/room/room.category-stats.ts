import { sql, type TransactionSql } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import type { RoomSeatRow } from './room.repo.js';
import type { RoomGameId } from './room.types.js';

/**
 * How well each player does per question category (Quiz Match's category cards): counts only, never a question or an
 * answer. Written once per completed match (a receipt per match), for signed-in human seats only.
 */

export interface SeatCategoryStat { seat: number; categoryId: string; answered: number; correct: number }
export type CategoryStatsByCategory = Record<string, { answered: number; correct: number }>;

/** A category's all-players accuracy is shown once this many answers from at least GLOBAL_MIN_PLAYERS players are in. */
export const GLOBAL_MIN_ANSWERED = 100;
export const GLOBAL_MIN_PLAYERS = 5;

/**
 * Adds a completed match's counts, in the caller's transaction (under the match lock). Its own savepoint: a failure
 * here is logged and leaves the match's ending untouched — the match then has no receipt, and the recovery sweep
 * (retryCategoryStats) adds it later. A match already recorded adds nothing; a match with nothing to count still gets
 * its receipt, so the sweep never looks at it again.
 */
export async function recordCategoryStats(
  tx: TransactionSql, matchId: string, game: RoomGameId, seats: readonly RoomSeatRow[], stats: readonly SeatCategoryStat[],
): Promise<boolean> {
  const userOf = new Map(seats.filter((s) => s.admitted && s.seat !== null && !s.is_guest && !s.is_ai).map((s) => [s.seat!, s.user_id]));
  const rows = stats.flatMap((s) => {
    const userId = userOf.get(s.seat);
    if (!userId || s.answered <= 0 || s.correct < 0 || s.correct > s.answered || !s.categoryId) return [];
    return [{ userId, categoryId: s.categoryId, answered: s.answered, correct: s.correct }];
  });
  try {
    await tx.savepoint(async (savepoint) => {
      const sp = savepoint as unknown as typeof sql;
      const [receipt] = await sp<Array<{ match_id: string }>>`
        INSERT INTO user_category_stat_receipts (match_id) VALUES (${matchId}) ON CONFLICT DO NOTHING RETURNING match_id`;
      if (!receipt || rows.length === 0) return;
      await sp`
        INSERT INTO user_category_stats (user_id, game, category_id, answered, correct)
        SELECT r.user_id, ${game}, r.category_id, r.answered, r.correct
        FROM unnest(
          ${rows.map((r) => r.userId)}::uuid[], ${rows.map((r) => r.categoryId)}::text[],
          ${rows.map((r) => r.answered)}::int[], ${rows.map((r) => r.correct)}::int[]
        ) AS r(user_id, category_id, answered, correct)
        ON CONFLICT (user_id, game, category_id) DO UPDATE SET
          answered = user_category_stats.answered + EXCLUDED.answered,
          correct = user_category_stats.correct + EXCLUDED.correct,
          updated_at = now()`;
    });
  } catch (error) {
    logger.warn({ err: error, matchId }, 'Category stats not recorded (the recovery sweep retries)');
    return false;
  }
  return true;
}

/** Completed matches this recent with no receipt are retried by the sweep (older ones are left as they are). */
export const CATEGORY_STATS_RETRY_DAYS = 2;

export const categoryStatsRepo = {
  /** Completed matches of these games, ended within the retry window, whose counts were never recorded. */
  async unrecorded(games: readonly RoomGameId[], limit: number): Promise<Array<{ id: string; game: RoomGameId; engine_version: number; state: unknown }>> {
    if (games.length === 0) return [];
    return sql<Array<{ id: string; game: RoomGameId; engine_version: number; state: unknown }>>`
      SELECT m.id, m.game, m.engine_version, m.state FROM room_matches m
      WHERE m.ended_at > now() - make_interval(days => ${CATEGORY_STATS_RETRY_DAYS}) AND m.status = 'completed'
        AND m.game = ANY(${[...games]}::text[]) AND m.state IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM user_category_stat_receipts r WHERE r.match_id = m.id)
      ORDER BY m.ended_at
      LIMIT ${limit}`;
  },

  async forUser(userId: string, game: RoomGameId): Promise<CategoryStatsByCategory> {
    const rows = await sql<Array<{ category_id: string; answered: number; correct: number }>>`
      SELECT category_id, answered, correct FROM user_category_stats WHERE user_id = ${userId} AND game = ${game}`;
    return Object.fromEntries(rows.map((r) => [r.category_id, { answered: r.answered, correct: r.correct }]));
  },

  /**
   * Several players' counts in some categories, one query (the draft shows each side's record on every pool card).
   * Every requested user is in the map; a category they never answered is simply absent from their record.
   */
  async getCategoryStats(userIds: readonly string[], categoryIds: readonly string[], game: RoomGameId = 'zone_match'): Promise<Map<string, CategoryStatsByCategory>> {
    const users = [...new Set(userIds)];
    const out = new Map<string, CategoryStatsByCategory>(users.map((id) => [id, {}]));
    const categories = [...new Set(categoryIds)];
    if (users.length === 0 || categories.length === 0) return out;
    const rows = await sql<Array<{ user_id: string; category_id: string; answered: number; correct: number }>>`
      SELECT user_id, category_id, answered, correct FROM user_category_stats
      WHERE user_id = ANY(${users}::uuid[]) AND game = ${game} AND category_id = ANY(${categories}::text[])`;
    for (const r of rows) out.get(r.user_id)![r.category_id] = { answered: r.answered, correct: r.correct };
    return out;
  },

  /** Percent right (0–100) per category over every player, where enough answers are in. */
  async globalAccuracy(game: RoomGameId): Promise<Map<string, number>> {
    const rows = await sql<Array<{ category_id: string; answered: number; correct: number }>>`
      SELECT category_id, sum(answered)::float8 AS answered, sum(correct)::float8 AS correct
      FROM user_category_stats WHERE game = ${game}
        AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = user_category_stats.user_id AND u.partner_slug IS NOT NULL)
      GROUP BY category_id
      HAVING sum(answered) >= ${GLOBAL_MIN_ANSWERED} AND count(*) >= ${GLOBAL_MIN_PLAYERS}`;
    return new Map(rows.map((r) => [r.category_id, Math.round((100 * r.correct) / r.answered)]));
  },
};

/** For the room deal / draft: see categoryStatsRepo.getCategoryStats. */
export const getCategoryStats = (userIds: readonly string[], categoryIds: readonly string[], game: RoomGameId = 'zone_match') =>
  categoryStatsRepo.getCategoryStats(userIds, categoryIds, game);
