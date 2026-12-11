/**
 * Back-credit: Season XP for reward finishes recorded before the Road was switched on (or while it was off), through
 * the live path's own day credit (creditDayInTx): each Matchday day's missing finishes after the ones already credited,
 * in recorded order. Credited rows are never re-counted. Then streak milestones without XP, and owed grants. Idempotent.
 */
import type { TransactionSql } from '../../db/index.js';
import { sql } from '../../db/index.js';
import { XP_OUTCOMES, creditDayInTx, creditStreakMilestonesInTx, grantOwedInTx, isRoadEnabled, type DayCredit } from './season-road.service.js';

const db = (q: TransactionSql) => q as unknown as typeof sql;

/** Finishes credited, XP added (finishes, ranked extras, streak milestones) and finishes outside the manifest or any season. */
export type BackcreditResult = DayCredit;

/** Members with a counted finish or a streak milestone that has no ledger row yet, by id after `after`. */
export async function backcreditCandidates(after: string, limit: number): Promise<string[]> {
  const rows = await sql<Array<{ id: string }>>`
    SELECT u.id FROM users u
    WHERE u.id > ${after} AND NOT (u.is_guest OR u.is_ai OR u.partner_slug IS NOT NULL OR u.is_deleted)
      AND (
        EXISTS (
          SELECT 1 FROM reward_finishes f
          WHERE f.user_id = u.id AND f.outcome = ANY(${XP_OUTCOMES}) AND f.local_day IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM season_xp_ledger l WHERE l.user_id = f.user_id AND l.source = f.source AND l.ref = f.ref))
        OR EXISTS (
          SELECT 1 FROM reward_receipts r
          WHERE r.user_id = u.id AND r.kind IN ('streak', 'streak_30') AND r.key LIKE 'wstreak%'
            AND NOT EXISTS (SELECT 1 FROM season_xp_ledger l WHERE l.user_id = r.user_id AND l.source = 'streak' AND l.ref = r.key)))
    ORDER BY u.id LIMIT ${limit}`;
  return rows.map((r) => r.id);
}

export class RoadOffError extends Error {
  constructor() {
    super('The Season Road is off (SEASON3_ROAD_ENABLED and SEASON3_REWARDS_ENABLED must both be on): back-credit writes nothing');
  }
}

/** One member, under their row lock (the finish path's lock order: users first). Refused while the Road is off. */
export async function backcreditUserInTx(tx: TransactionSql, userId: string): Promise<BackcreditResult> {
  if (!isRoadEnabled()) throw new RoadOffError();
  const q = db(tx);
  const result: BackcreditResult = { finishes: 0, xp: 0, skipped: 0 };
  const [user] = await q<Array<{ ok: boolean }>>`
    SELECT NOT (is_guest OR is_ai OR partner_slug IS NOT NULL OR is_deleted OR deleted_at IS NOT NULL OR pending_deletion_at IS NOT NULL) AS ok
    FROM users WHERE id = ${userId} FOR NO KEY UPDATE`;
  if (!user?.ok) return result;

  const days = (await q<Array<{ d: string }>>`
    SELECT DISTINCT f.local_day::text AS d FROM reward_finishes f
    WHERE f.user_id = ${userId} AND f.outcome = ANY(${XP_OUTCOMES}) AND f.local_day IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM season_xp_ledger l WHERE l.user_id = f.user_id AND l.source = f.source AND l.ref = f.ref)
    ORDER BY 1`).map((r) => r.d);
  for (const localDay of days) {
    const day = await creditDayInTx(tx, userId, localDay);
    result.finishes += day.finishes;
    result.xp += day.xp;
    result.skipped += day.skipped;
  }
  result.xp += await creditStreakMilestonesInTx(tx, userId, true);
  await grantOwedInTx(tx, userId);
  return result;
}
