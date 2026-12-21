import { logger } from '../../core/logger.js';
import type { TransactionSql } from '../../db/index.js';
import { badgesProjecting } from './badges.definitions.js';
import { refreshDerivedInTx } from './badges.derived.js';
import { db } from './badges.repo.js';

/**
 * After a reward finish was recorded (Matchday, streak, per-game days, rank peak): the member's derived badges, in the
 * finish's own transaction and its own savepoint. Never fails the finish; a miss is caught up on the next finish, the
 * cabinet read or the sweep (derived badges are recomputed from their sources).
 */
export async function afterRewardFinishInTx(
  tx: TransactionSql, userId: string, sourceRef: string, finish: { newMatchday: boolean; ranked: boolean; game: string; localDay: string | null },
): Promise<void> {
  if (!badgesProjecting() || !finish.localDay) return;
  try {
    // Every statement inside the savepoint: an error here must never abort the finish's own transaction.
    await (tx as unknown as { savepoint<T>(fn: (sp: TransactionSql) => Promise<T>): Promise<T> }).savepoint(async (sp) => {
      // Only a finish that can move a derived badge re-evaluates: a new Matchday (streak), a ranked result (rank peak),
      // or the first finish of this game on this day (Mastery, All-Rounder).
      if (!finish.newMatchday && !finish.ranked) {
        const [row] = await db(sp)<Array<{ n: number }>>`
          SELECT COUNT(*)::int AS n FROM reward_finishes WHERE user_id = ${userId} AND game_key = ${finish.game} AND local_day = ${finish.localDay}`;
        if ((row?.n ?? 0) > 1) return [];
      }
      return refreshDerivedInTx(sp, userId, { sourceRef });
    });
  } catch (error) {
    logger.warn({ err: error, userId, sourceRef }, 'Derived badges not refreshed after a finish');
  }
}
