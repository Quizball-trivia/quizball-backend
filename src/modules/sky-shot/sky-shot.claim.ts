import { logger } from '../../core/logger.js';
import { sql, type TransactionSql } from '../../db/index.js';
import { isRewardsEnabled, recordFinishInTx, rewardsReady } from '../rewards/rewards.service.js';
import { KICKS_PER_DAY } from './sky-shot.rules.js';

const SOURCE = 'sky_shot';

/** How long after it was played a practice run can still start an account's streak, and how new that account must be. */
const WINDOW = '24 hours';

type Run = { id: string; state: { res?: Array<{ pts?: number }> } | null; created_at: Date; completed_at: Date };

/**
 * A visitor's practice Longshot becomes a brand-new account's finish of that day, once: the account's Matchday and its
 * first streak day are the ones the visitor already played for. It is recorded as the member's own finish, so it earns
 * exactly what playing the day as a member does and nothing more (everything it pays is keyed by the day: playing the
 * day again as a member pays nothing twice).
 *
 * Never the score. A practice run can be started again in another tab, so it stays off the board; the member plays the
 * day for a place on it.
 *
 * Only: an account created within the last day with no Longshot finish of its own, and a practice run of a day that was
 * live when it was finished, completed within the last day and before the account existed (the visitor who became the
 * account, not a run played later while signed out), that no account has taken. One run per account: the newest. A run
 * of yesterday's day counts as yesterday's, as it would have for a member. All seven kicks must have been opened, the
 * member rule (a kick is only ever opened by the player's own move, so a run left alone never gets there). Returns the run it counted (the
 * finish's own reference, for the screen that shows what a finish earned); anything else is null, and a failure is null
 * too: sign-up never depends on this.
 */
export async function claimPracticeLongshot(memberUserId: string, guestTokenHash: string): Promise<string | null> {
  if (!isRewardsEnabled()) return null;
  try {
    return await sql.begin(async (tx) => {
      const q = tx as unknown as typeof sql;
      if (!(await rewardsReady(tx as unknown as TransactionSql))) return null;
      await q`SET LOCAL lock_timeout = '3s'`;
      const [session] = await q<Array<{ id: string }>>`
        SELECT id FROM guest_sessions WHERE token_hash = ${guestTokenHash} AND last_seen_at > now() - interval '30 days'`;
      if (!session) return null;
      // The account row first (every writer of a member's rewards takes it first): two claims for one account wait here.
      const [member] = await q<Array<{ fresh: boolean; created_at: Date }>>`
        SELECT created_at > now() - ${WINDOW}::interval AS fresh, created_at FROM users
        WHERE id = ${memberUserId} AND NOT is_guest AND NOT is_ai AND NOT is_seed AND NOT is_deleted
          AND deleted_at IS NULL AND pending_deletion_at IS NULL
        FOR NO KEY UPDATE`;
      if (!member?.fresh) return null;
      const [own] = await q<Array<{ n: number }>>`SELECT 1 AS n FROM reward_finishes WHERE user_id = ${memberUserId} AND source = ${SOURCE} LIMIT 1`;
      if (own) return null;
      // The run row is locked: two accounts holding the same practice session cannot both take it.
      const [run] = await q<Run[]>`
        SELECT id, state, created_at, completed_at FROM sky_shot_runs
        WHERE guest_id = ${session.id} AND done AND completed_at IS NOT NULL
          AND completed_at > now() - ${WINDOW}::interval AND completed_at <= closes_at
          AND completed_at <= ${member.created_at}
        ORDER BY completed_at DESC LIMIT 1
        FOR UPDATE`;
      if (!run) return null;
      const [taken] = await q<Array<{ n: number }>>`SELECT 1 AS n FROM reward_finishes WHERE source = ${SOURCE} AND ref = ${run.id} LIMIT 1`;
      if (taken) return null;
      // The member rule: all seven kicks reached, even with every answer wrong.
      const kicks = run.state?.res ?? [];
      if (kicks.length !== KICKS_PER_DAY) return null;
      const finish = await recordFinishInTx(tx as unknown as TransactionSql, {
        userId: memberUserId, source: SOURCE, ref: run.id, game: SOURCE, kind: 'daily', minPlayMs: 0,
        finishedAt: run.completed_at, startedAt: run.created_at, good: kicks.every((kick) => (kick.pts ?? 0) > 0), played: true,
      });
      return finish !== null && finish.outcome !== 'not_eligible' ? run.id : null;
    }) as string | null;
  } catch (error) {
    logger.warn({ err: error, memberUserId }, 'A practice Longshot could not be added to a new account');
    return null;
  }
}
