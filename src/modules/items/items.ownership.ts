import type { TransactionSql } from 'postgres';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { isSeason3ItemsEnabled } from '../store/game-items.js';

/**
 * "X % of players own this", earned items only (ITEM-RARITY R-5): owners ÷ the season's members (members with a
 * Matchday in the item's own season window for a dated item, else since the open season started; guests, bots,
 * partner and deleted accounts never count), recomputed by one
 * replica at a time every few hours into item_ownership_stats. Requests read that table (cached), never the inventory.
 */

export interface OwnedShare {
  /** Percent, bucketed: one decimal under 1 %, whole numbers above. */
  pct: number;
  /** True when the real share is under 0.1 % (shown as "< 0.1 %"). */
  below: boolean;
  owners: number;
  members: number;
}

const EVERY_MS = 30 * 60_000;
const STALE_MS = 6 * 60 * 60_000;
const READ_CACHE_MS = 5 * 60_000;
const LOCK_KEY = 'item-ownership-stats';

/** The display bucket of owners ÷ members. */
export function bucketShare(owners: number, members: number): OwnedShare | null {
  if (members <= 0) return null;
  const raw = (100 * owners) / members;
  if (owners > 0 && raw < 0.1) return { pct: 0.1, below: true, owners, members };
  const pct = raw < 1 ? Math.round(raw * 10) / 10 : Math.round(raw);
  return { pct, below: false, owners, members };
}

let read: { at: number; shares: Map<string, OwnedShare> } | null = null;
export const resetOwnedSharesForTests = (): void => {
  read = null;
};

export async function ownedShares(): Promise<Map<string, OwnedShare>> {
  if (read && Date.now() - read.at < READ_CACHE_MS) return read.shares;
  const rows = await sql<Array<{ product_id: string; owners: number; members: number }>>`SELECT product_id, owners, members FROM item_ownership_stats`;
  const shares = new Map(rows.flatMap((r) => {
    const share = bucketShare(r.owners, r.members);
    return share ? [[r.product_id, share] as const] : [];
  }));
  read = { at: Date.now(), shares };
  return shares;
}

/**
 * Recomputes every earn-only item's owners and the season's members. One replica at a time (advisory lock); skipped
 * while the last run is fresher than `staleMs`. Returns the rows written (0 when skipped).
 */
export async function refreshOwnershipStats(staleMs = STALE_MS): Promise<number> {
  const run = async (raw: TransactionSql): Promise<number> => {
    const tx = raw as unknown as typeof sql;
    await tx.unsafe(`SET LOCAL statement_timeout = 20000`);
    await tx.unsafe(`SET LOCAL lock_timeout = 1000`);
    const [lock] = await tx<Array<{ ok: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext(${LOCK_KEY})) AS ok`;
    if (!lock?.ok) return 0;
    const [fresh] = await tx<Array<{ at: Date | null }>>`SELECT MIN(computed_at) AS at FROM item_ownership_stats`;
    if (staleMs > 0 && fresh?.at && Date.now() - new Date(fresh.at).getTime() < staleMs) {
      const [missing] = await tx<Array<{ n: number }>>`
        SELECT COUNT(*)::int AS n FROM store_products p
        WHERE p.type IN ('cosmetic', 'avatar') AND (p.metadata->>'acquire' = 'earn' OR p.metadata @> '{"rewardOnly":true}')
          AND NOT EXISTS (SELECT 1 FROM item_ownership_stats s WHERE s.product_id = p.id)`;
      if (!missing?.n) return 0;
    }
    // Each earned item's cohort: a dated item (metadata.season) counts the members of its own season window, so its
    // share doesn't move once a later season opens; a lifetime item counts the open season's members. One pass over
    // the matchdays per distinct window and one over the inventory (by the earned products).
    const written = await tx`
      WITH open_season AS (
        SELECT COALESCE((SELECT starts_at::date FROM seasons WHERE status = 'open' ORDER BY number DESC LIMIT 1), now()::date - 90) AS starts
      ), earned AS (
        -- A dated item whose season has no row yet gets no window (no share shown), never another season's cohort.
        SELECT p.id,
          CASE WHEN s.number IS NOT NULL THEN s.starts_at::date WHEN p.metadata ? 'season' THEN NULL ELSE (SELECT starts FROM open_season) END AS win_from,
          CASE WHEN s.number IS NOT NULL THEN COALESCE(s.ends_at::date, 'infinity'::date) WHEN p.metadata ? 'season' THEN NULL ELSE 'infinity'::date END AS win_to
        FROM store_products p
        LEFT JOIN seasons s ON s.number = CASE WHEN p.metadata->>'season' ~ '^[0-9]+$' THEN (p.metadata->>'season')::int END
        WHERE p.type IN ('cosmetic', 'avatar') AND (p.metadata->>'acquire' = 'earn' OR p.metadata @> '{"rewardOnly":true}')
      ), windows AS (
        SELECT DISTINCT win_from, win_to FROM earned WHERE win_from IS NOT NULL
      ), members AS (
        SELECT DISTINCT w.win_from, w.win_to, m.user_id
        FROM windows w
        JOIN reward_matchdays m ON m.local_day >= w.win_from AND m.local_day <= w.win_to
        JOIN users u ON u.id = m.user_id
        WHERE NOT (u.is_guest OR u.is_ai OR u.partner_slug IS NOT NULL OR u.is_deleted OR u.deleted_at IS NOT NULL)
      ), member_counts AS (
        SELECT win_from, win_to, COUNT(*)::int AS n FROM members GROUP BY win_from, win_to
      ), owners AS (
        SELECT e.id AS product_id, COUNT(*)::int AS n
        FROM earned e
        JOIN user_inventory ui ON ui.product_id = e.id
        JOIN members mb ON mb.user_id = ui.user_id AND mb.win_from = e.win_from AND mb.win_to = e.win_to
        GROUP BY e.id
      )
      INSERT INTO item_ownership_stats (product_id, owners, members, computed_at)
      SELECT e.id, COALESCE(o.n, 0), COALESCE(c.n, 0), now()
      FROM earned e
      LEFT JOIN owners o ON o.product_id = e.id
      LEFT JOIN member_counts c ON c.win_from = e.win_from AND c.win_to = e.win_to
      ON CONFLICT (product_id) DO UPDATE SET owners = EXCLUDED.owners, members = EXCLUDED.members, computed_at = EXCLUDED.computed_at`;
    read = null;
    return written.count;
  };
  return (await sql.begin(run)) as number;
}

let timer: ReturnType<typeof setInterval> | null = null;
let running: Promise<unknown> | null = null;

const tick = () => {
  if (running || !isSeason3ItemsEnabled()) return;
  running = refreshOwnershipStats()
    .then((n) => { if (n > 0) logger.info({ items: n }, 'Item ownership stats refreshed'); })
    .catch((error: unknown) => logger.warn({ err: error }, 'Item ownership stats not refreshed'))
    .finally(() => { running = null; });
};

export function startItemOwnershipSweeper(): void {
  if (timer) return;
  setTimeout(tick, 15_000).unref();
  timer = setInterval(tick, EVERY_MS);
  timer.unref();
}

export async function stopItemOwnershipSweeper(): Promise<void> {
  if (timer) clearInterval(timer);
  timer = null;
  if (running) await running;
}
