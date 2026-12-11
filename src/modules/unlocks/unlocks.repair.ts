import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import type { Json } from '../../db/types.js';
import { badgesVisible } from '../badges/badges.definitions.js';
import { grantEvents, type UnlockEventInput } from './unlocks.record.js';

/**
 * The repair behind the feed's reads: an announcement whose write failed (the grant committed, its savepoint did not)
 * is rebuilt from the grant's own rows: an earn receipt whose transaction created the inventory row (same timestamp:
 * one transaction), and each badge grade in badge_grade_history. Only grants since the feed's start marker and within
 * REPAIR_WINDOW, so history is never announced; ON CONFLICT DO NOTHING, so a written event is never touched.
 */

export const REPAIR_WINDOW_MS = 24 * 60 * 60_000;
const REPAIR_EVERY_MS = 60_000;
const lastRepair = new Map<string, number>();
let started: Date | null = null;

export const resetUnlockRepairForTests = (): void => {
  lastRepair.clear();
  started = null;
};

/** The feed's start (the first read while it is on); written once. */
async function feedStart(): Promise<Date> {
  if (started) return started;
  await sql`INSERT INTO unlock_feed_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING`;
  const [row] = await sql<Array<{ started_at: Date }>>`SELECT started_at FROM unlock_feed_state WHERE id = 1`;
  started = row!.started_at;
  return started;
}

/** At most once a minute per member and process; never fails the read. */
export async function repairUnlocksFor(userId: string, opts: { force?: boolean } = {}): Promise<number> {
  const now = Date.now();
  if (!opts.force && now - (lastRepair.get(userId) ?? 0) < REPAIR_EVERY_MS) return 0;
  lastRepair.set(userId, now);
  if (lastRepair.size > 10_000) lastRepair.clear();
  try {
    const start = await feedStart();
    const since = new Date(Math.max(start.getTime(), now - REPAIR_WINDOW_MS));
    const items = await sql`
      INSERT INTO unlock_events (user_id, kind, ref, payload, created_at)
      SELECT r.user_id, 'item', r.product_id::text, jsonb_build_object('productId', r.product_id, 'source', r.source_ref), r.granted_at
      FROM item_grant_receipts r
      JOIN user_inventory ui ON ui.user_id = r.user_id AND ui.product_id = r.product_id AND ui.acquired_at = r.granted_at
      WHERE r.user_id = ${userId} AND r.granted_at >= ${since} AND r.revoked_at IS NULL
        AND (${badgesVisible()} OR r.source_ref NOT LIKE 'grant:%')
      ORDER BY r.granted_at
      ON CONFLICT (user_id, kind, ref) DO NOTHING RETURNING 1`;
    let written = items.length;
    if (badgesVisible()) {
      const steps = await sql<Array<{ id: string; badge_key: string; scope_key: string; grade: number; at: Date; previous: number | null }>>`
        SELECT g.id, g.badge_key, g.scope_key, h.grade::int AS grade, h.at,
          (SELECT max(p.grade)::int FROM badge_grade_history p WHERE p.grant_id = g.id AND p.grade < h.grade) AS previous
        FROM badge_grade_history h JOIN badge_grants g ON g.id = h.grant_id
        WHERE g.user_id = ${userId} AND g.revoked_at IS NULL AND h.at >= ${since}
        ORDER BY h.at, h.grade`;
      // A step's medal before its titles, as the live write orders them.
      const events: Array<UnlockEventInput & { at: Date; n: number }> = steps.flatMap((s) =>
        grantEvents({ id: s.id, badgeKey: s.badge_key, scopeKey: s.scope_key, grade: s.grade }, s.previous ?? 0).map((e, n) => ({ ...e, at: s.at, n })));
      for (const e of events) {
        const rows = await sql`
          INSERT INTO unlock_events (user_id, kind, ref, payload, created_at)
          VALUES (${userId}, ${e.kind}, ${e.ref}, ${sql.json(e.payload as Json)}, ${e.at}::timestamptz + make_interval(secs => ${e.n / 1_000_000}))
          ON CONFLICT (user_id, kind, ref) DO NOTHING RETURNING 1`;
        written += rows.length;
      }
    }
    if (written > 0) logger.warn({ userId, written }, 'Unlock events repaired');
    return written;
  } catch (error) {
    logger.warn({ err: error, userId }, 'Unlock repair failed');
    return 0;
  }
}
