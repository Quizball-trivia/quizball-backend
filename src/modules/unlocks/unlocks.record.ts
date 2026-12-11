import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { sql, type TransactionSql } from '../../db/index.js';
import type { Json } from '../../db/types.js';
import { BADGE_BY_KEY, badgesVisible } from '../badges/badges.definitions.js';
import { TITLE_DEFS } from '../badges/badges.titles.js';

/**
 * The write side of the unlock feed (unlock_events): called by the earn writers inside their transaction. Imports only
 * definitions, so the items and badges modules can call in without a cycle. Never fails its caller: each write runs
 * in its own savepoint and a failure is logged (the grant itself always stands); the feed's read repairs a lost
 * announcement from the grant's own rows (repairUnlocksFor).
 */

type Q = TransactionSql | typeof sql;
const db = (q: Q) => q as typeof sql;

export type UnlockKind = 'item' | 'badge' | 'title';
export interface UnlockEventInput { kind: UnlockKind; ref: string; payload: Record<string, unknown> }

let override: boolean | null = null;
export const unlocksEnabled = (): boolean => override ?? config.SEASON3_UNLOCKS_ENABLED;
export const setUnlocksEnabledForTests = (on: boolean | null): void => {
  override = on;
};

let ready = false;
/** Whether this database has both unlock migrations (checked until true). */
export async function unlocksReady(q: Q = sql): Promise<boolean> {
  if (ready) return true;
  const [row] = await db(q)<Array<{ ok: boolean }>>`
    SELECT to_regclass('public.unlock_feed_state') IS NOT NULL
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'unlock_events' AND column_name = 'claim_token') AS ok`;
  ready = Boolean(row?.ok);
  return ready;
}

/** The feed is on and this database has its table (what the reads and the badge strip's switch-over go by). */
export async function unlockFeedActive(): Promise<boolean> {
  return unlocksEnabled() && (await unlocksReady());
}

/** Badge medals the cabinet shows (Professor and title-only grants carry titles, never a medal). */
export const showsAsBadge = (badgeKey: string): boolean => badgeKey !== 'professor' && !BADGE_BY_KEY.get(badgeKey)?.titleOnly;

/** Idempotent: one row per member, kind and ref. True when a row was written. */
export async function recordUnlockInTx(q: Q, userId: string, event: UnlockEventInput): Promise<boolean> {
  return (await recordAll(q, userId, async () => [event])) > 0;
}

let failNext = false;
/** Tests only: the next unlock write fails inside its savepoint (as a transient database error would). */
export const failNextUnlockWriteForTests = (): void => {
  failNext = true;
};

/** Every read and write in one savepoint: a failure here never aborts the caller's transaction. */
async function recordAll(q: Q, userId: string, build: (w: Q) => Promise<readonly UnlockEventInput[]>): Promise<number> {
  if (!unlocksEnabled()) return 0;
  const work = async (w: Q) => {
    if (!(await unlocksReady(w))) return 0;
    const events = await build(w);
    if (failNext) {
      failNext = false;
      await db(w)`SELECT 1/0`;
    }
    let written = 0;
    for (const e of events) {
      const rows = await db(w)`
        INSERT INTO unlock_events (user_id, kind, ref, payload) VALUES (${userId}, ${e.kind}, ${e.ref}, ${db(w).json(e.payload as Json)})
        ON CONFLICT (user_id, kind, ref) DO NOTHING RETURNING 1`;
      written += rows.length;
    }
    return written;
  };
  try {
    const tx = q as unknown as { savepoint?: <T>(fn: (sp: Q) => Promise<T>) => Promise<T> };
    return typeof tx.savepoint === 'function' ? await tx.savepoint((sp) => work(sp)) : await work(q);
  } catch (error) {
    logger.warn({ err: error, userId }, 'Unlock event not recorded');
    return 0;
  }
}

/** An earned item that was not held before (the earn writer added the inventory row). Not from a shadow badge grant. */
export async function recordItemUnlockInTx(q: Q, userId: string, productId: string, sourceRef: string): Promise<boolean> {
  if (sourceRef.startsWith('grant:') && !badgesVisible()) return false;
  return recordUnlockInTx(q, userId, { kind: 'item', ref: productId, payload: { productId, source: sourceRef } });
}

/** The events of one grade step: the medal at its new grade and each title the step newly reaches (above `previous`). */
export function grantEvents(change: { id: string; badgeKey: string; scopeKey: string; grade: number }, previous: number): UnlockEventInput[] {
  if (!BADGE_BY_KEY.has(change.badgeKey)) return [];
  const events: UnlockEventInput[] = [];
  const base = { grantId: change.id, badge: change.badgeKey, scope: change.scopeKey };
  if (showsAsBadge(change.badgeKey)) {
    events.push({ kind: 'badge', ref: `${change.badgeKey}:${change.scopeKey}:g${change.grade}`, payload: { ...base, grade: change.grade } });
  }
  for (const t of TITLE_DEFS) {
    if (t.source.kind !== 'grant' || t.source.badge !== change.badgeKey || t.source.minGrade > change.grade || t.source.minGrade <= previous) continue;
    if (t.source.maxGrade !== undefined && change.grade > t.source.maxGrade) continue;
    events.push({ kind: 'title', ref: `${t.id}:grant:${change.id}`, payload: { ...base, titleId: t.id, minGrade: t.source.minGrade } });
  }
  return events;
}

/**
 * A badge grant that was created or rose a grade: the badge's new grade (a medal the cabinet shows) and every title
 * this step newly grants. Nothing while badges are hidden (shadow grants are never announced).
 */
export async function recordGrantUnlocksInTx(q: Q, userId: string, change: { id: string; badgeKey: string; scopeKey: string; grade: number; isNew: boolean }): Promise<void> {
  if (!unlocksEnabled() || !badgesVisible() || !BADGE_BY_KEY.has(change.badgeKey)) return;
  await recordAll(q, userId, async (w) => {
    let previous = 0;
    if (!change.isNew) {
      // The grade before this step (the history holds every grade a grant reached); unknown = the step below.
      const [row] = await db(w)<Array<{ grade: number | null }>>`
        SELECT max(grade)::int AS grade FROM badge_grade_history WHERE grant_id = ${change.id} AND grade < ${change.grade}`;
      previous = row?.grade ?? change.grade - 1;
    }
    return grantEvents(change, previous);
  });
}
