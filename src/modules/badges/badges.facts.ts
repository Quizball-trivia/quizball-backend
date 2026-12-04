import { logger } from '../../core/logger.js';
import { sql, type TransactionSql } from '../../db/index.js';
import type { RoomSeatBadgeFacts } from '../room/room.engine.js';
import { BADGE_BY_KEY, badgesProjecting, gradeFor, specialistGrade } from './badges.definitions.js';
import { refreshDerivedInTx } from './badges.derived.js';
import { badgesRepo, db, type GrantChange } from './badges.repo.js';

/** Bumped when a feat rule changes; stored on each match receipt. */
export const FEAT_RULE_VERSION = 1;
/** Win-derived credit stops from this queue meeting with the same person within 24 h (the ranked repeat policy). */
const REPEAT_FROM_MEETING = 3;

interface SeatLike { user_id: string; seat: number | null; admitted: boolean; is_guest: boolean; is_ai?: boolean }

/** Queue matches of this game the two people finished together in the 24 h up to and including this one. */
async function meetings(tx: TransactionSql, matchId: string, a: string, b: string): Promise<number> {
  const [row] = await db(tx)<Array<{ n: number }>>`
    WITH me AS (SELECT game, ended_at FROM room_matches WHERE id = ${matchId})
    SELECT COUNT(*)::int AS n FROM room_matches m, me
    WHERE m.game = me.game AND m.origin = 'queue' AND m.status = 'completed'
      AND m.ended_at > me.ended_at - interval '24 hours' AND m.ended_at <= me.ended_at
      AND EXISTS (SELECT 1 FROM room_seats s WHERE s.match_id = m.id AND s.user_id = ${a} AND s.admitted)
      AND EXISTS (SELECT 1 FROM room_seats s WHERE s.match_id = m.id AND s.user_id = ${b} AND s.admitted)`;
  return row?.n ?? 0;
}

/** One count per fact: the match by default; Perfect Ten passes its list, so the same list found again counts nothing. */
async function countFeat(tx: TransactionSql, userId: string, badgeKey: string, matchId: string, factRef = `room:${matchId}`): Promise<GrantChange | null> {
  const ref = `room:${matchId}`;
  if (!(await badgesRepo.insertFact(tx, userId, badgeKey, '', factRef))) return null;
  const counter = await badgesRepo.addToCounter(tx, userId, badgeKey, '', { count: 1 });
  const def = BADGE_BY_KEY.get(badgeKey)!;
  return badgesRepo.upsertGrant(tx, { userId, badgeKey, grade: gradeFor(def, counter.count), ruleVersion: def.ruleVersion, sourceRef: ref, evidence: { count: counter.count } });
}

async function countSpecialist(tx: TransactionSql, userId: string, matchId: string, s: { categoryId: string; faced: number; correct: number }): Promise<GrantChange | null> {
  if (s.faced <= 0 || s.correct < 0 || s.correct > s.faced) return null;
  const scope = `zone_match:${s.categoryId}`;
  const ref = `room:${matchId}`;
  if (!(await badgesRepo.insertFact(tx, userId, 'specialist', scope, ref))) return null;
  const counter = await badgesRepo.addToCounter(tx, userId, 'specialist', scope, { answered: s.faced, correct: s.correct });
  const grade = specialistGrade(counter.answered, counter.correct);
  return badgesRepo.upsertGrant(tx, {
    userId, badgeKey: 'specialist', scopeKey: scope, grade, ruleVersion: BADGE_BY_KEY.get('specialist')!.ruleVersion, sourceRef: ref,
    evidence: { faced: counter.answered, correct: counter.correct },
  });
}

/**
 * A completed room match's badge evidence, once (the receipt), in the finishing transaction under the match lock and
 * in its own savepoint: a failure is logged and leaves the match's ending untouched; the match then has no receipt and
 * the sweep records it later. Only queue matches earn, and only for signed-in member seats. The members' rows are
 * locked first, in id order, like every other writer of a member's rewards (no lock-order inversion with them).
 */
export async function recordRoomBadgeFacts(
  tx: TransactionSql, matchId: string, seats: readonly SeatLike[], facts: RoomSeatBadgeFacts[] | null,
): Promise<GrantChange[] | null> {
  if (!badgesProjecting()) return [];
  try {
    return await (tx as unknown as { savepoint<T>(fn: (sp: TransactionSql) => Promise<T>): Promise<T> }).savepoint(async (sp) => {
      if (!(await badgesRepo.insertMatchReceipt(sp, matchId, FEAT_RULE_VERSION))) return [];
      // Nothing to credit (most matches of a game whose feats are rare): the receipt is the only write.
      if (!facts?.length) return [];
      const [match] = await db(sp)<Array<{ origin: string | null }>>`SELECT origin FROM room_matches WHERE id = ${matchId}`;
      if (match?.origin !== 'queue') return [];
      const humans = seats.filter((s) => s.admitted && s.seat !== null && !s.is_guest && !s.is_ai);
      const ids = [...new Set(humans.map((s) => s.user_id))].sort();
      if (ids.length === 0) return [];
      const earners = new Set((await db(sp)<Array<{ id: string }>>`
        SELECT id FROM users WHERE id = ANY(${ids}::uuid[])
          AND NOT (is_guest OR is_ai OR partner_slug IS NOT NULL OR is_deleted OR deleted_at IS NOT NULL OR pending_deletion_at IS NOT NULL)
        ORDER BY id FOR NO KEY UPDATE`).map((u) => u.id));
      const changes: GrantChange[] = [];
      const humanBySeat = new Map(humans.map((s) => [s.seat!, s.user_id]));
      for (const f of facts) {
        const userId = humanBySeat.get(f.seat);
        if (!userId || !earners.has(userId)) continue;
        const before = changes.length;
        if (f.perfect) {
          const c = await countFeat(sp, userId, 'perfect_match', matchId);
          if (c) changes.push(c);
        }
        if (f.comeback) {
          const opponent = humans.find((s) => s.seat !== f.seat)?.user_id;
          const repeat = opponent ? (await meetings(sp, matchId, userId, opponent)) >= REPEAT_FROM_MEETING : false;
          if (!repeat) {
            const c = await countFeat(sp, userId, 'comeback', matchId);
            if (c) changes.push(c);
          }
        }
        for (const list of f.perfectTen ?? []) {
          const c = await countFeat(sp, userId, 'perfect_ten', matchId, `tenable_list:${list}`);
          if (c) changes.push(c);
        }
        for (const s of f.specialist) {
          const c = await countSpecialist(sp, userId, matchId, s);
          if (c) changes.push(c);
        }
        if (changes.length > before) changes.push(...(await refreshDerivedInTx(sp, userId, { metaOnly: true, sourceRef: `room:${matchId}` })));
      }
      return changes;
    });
  } catch (error) {
    logger.warn({ err: error, matchId }, 'Badge facts not recorded (the sweep retries)');
    return null;
  }
}

/**
 * The projection's heartbeat: a gap of more than 10 minutes (it was switched off, or no replica ran it) starts a new
 * activation, so matches that ended while it was off are never credited later.
 */
export async function badgeActivationTick(): Promise<void> {
  if (!badgesProjecting()) return;
  await sql`
    INSERT INTO badge_activation DEFAULT VALUES
    ON CONFLICT (id) DO UPDATE SET
      activated_at = CASE WHEN badge_activation.heartbeat_at < now() - interval '10 minutes' THEN now() ELSE badge_activation.activated_at END,
      heartbeat_at = now()`;
}

export type SweepCursor = { endedAt: Date; id: string } | null;

/**
 * Completed queue matches of these games ended since the activation with no badge receipt, oldest first, after the
 * cursor (the caller keeps it, so a match that keeps failing can't hold up the ones behind it: it is retried next lap).
 */
export async function unrecordedMatches(games: readonly string[], limit: number, after: SweepCursor = null): Promise<Array<{ id: string; game: string; engine_version: number; state: unknown; ended_at: Date }>> {
  if (games.length === 0 || !badgesProjecting()) return [];
  return sql<Array<{ id: string; game: string; engine_version: number; state: unknown; ended_at: Date }>>`
    SELECT m.id, m.game, m.engine_version, m.state, m.ended_at FROM room_matches m, badge_activation a
    WHERE m.status = 'completed' AND m.origin = 'queue' AND m.game = ANY(${[...games]}::text[]) AND m.state IS NOT NULL
      AND m.ended_at >= a.activated_at
      AND (${after === null} OR (m.ended_at, m.id) > (${after?.endedAt ?? new Date(0)}::timestamptz, ${after?.id ?? '00000000-0000-0000-0000-000000000000'}::uuid))
      AND NOT EXISTS (SELECT 1 FROM badge_match_receipts r WHERE r.match_id = m.id)
    ORDER BY m.ended_at, m.id
    LIMIT ${limit}`;
}
