import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { sql, type TransactionSql } from '../../db/index.js';
import { recordItemUnlockInTx } from '../unlocks/unlocks.record.js';
import { TIER_NAMES } from '../rank/rank.formula.js';
import { itemMetaOf, type EarnPath } from './items.meta.js';

/**
 * Earned items: granted inside the transaction of the honour that earns them (a badge grant or grade-up), with one
 * receipt per member and item (item_grant_receipts), so a retry or a second writer never grants twice. Imports nothing
 * from the badges module (the badge writer calls in here).
 */

type Q = TransactionSql | typeof sql;
const db = (q: Q) => q as typeof sql;

export interface EarnProduct {
  id: string;
  slug: string;
  type: string;
  metadata: Record<string, unknown>;
  earn: EarnPath;
}

const CACHE_MS = 60_000;
let cache: { at: number; rows: EarnProduct[] } | null = null;
let seasons: { at: number; rows: Array<{ number: number; starts: string; ends: string | null }> } | null = null;

/** Every product with an earn path (earned or "both"), whatever its sale status. Cached for a minute. */
export async function earnProducts(q: Q = sql): Promise<EarnProduct[]> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.rows;
  const rows = await db(q)<Array<{ id: string; slug: string; type: string; metadata: Record<string, unknown> }>>`
    SELECT id, slug, type, metadata FROM store_products
    WHERE type IN ('cosmetic', 'avatar') AND metadata ? 'earn'
    ORDER BY sort_order, slug`;
  const parsed = rows.flatMap((row) => {
    const meta = itemMetaOf(row.metadata);
    return meta.earn && meta.acquire !== 'buy' ? [{ ...row, earn: meta.earn }] : [];
  });
  cache = { at: Date.now(), rows: parsed };
  return parsed;
}

export const resetEarnCachesForTests = (): void => {
  cache = null;
  seasons = null;
};

/** Season windows as local dates (a month counts for a season when it lies wholly inside it). */
async function seasonWindows(q: Q): Promise<Array<{ number: number; starts: string; ends: string | null }>> {
  if (seasons && Date.now() - seasons.at < CACHE_MS) return seasons.rows;
  const rows = await db(q)<Array<{ number: number; starts: string; ends: string | null }>>`
    SELECT number, starts_at::date::text AS starts, ends_at::date::text AS ends FROM seasons ORDER BY number`;
  seasons = { at: Date.now(), rows };
  return rows;
}

/** 'M:2026-12' → is that calendar month inside season `n`? Other scopes match any season-tagged path never. */
export async function scopeInSeason(q: Q, scopeKey: string, n: number): Promise<boolean> {
  const month = /^M:(\d{4})-(\d{2})$/.exec(scopeKey);
  if (!month) return false;
  const window = (await seasonWindows(q)).find((s) => s.number === n);
  if (!window) return false;
  const first = `${month[1]}-${month[2]}-01`;
  const last = new Date(Date.UTC(Number(month[1]), Number(month[2]), 0)).toISOString().slice(0, 10);
  return first >= window.starts && (window.ends === null || last <= window.ends);
}

/**
 * Gives `productId` to the member for this source honour: a receipt per member, item and source (a repeat honour keeps
 * its own; a refund of a bought copy never takes an earned one) and one inventory row. False when this source's receipt
 * already existed (a retry) or the member already held the item (receipt written, nothing added).
 */
export async function grantEarnedItemInTx(q: Q, userId: string, productId: string, sourceRef: string): Promise<boolean> {
  const receipt = await db(q)`
    INSERT INTO item_grant_receipts (user_id, product_id, source_ref) VALUES (${userId}, ${productId}, ${sourceRef})
    ON CONFLICT (user_id, product_id, source_ref) DO NOTHING RETURNING 1`;
  if (receipt.length === 0) return false;
  const added = await db(q)`
    INSERT INTO user_inventory (user_id, product_id, quantity) VALUES (${userId}, ${productId}, 1)
    ON CONFLICT (user_id, product_id) DO NOTHING RETURNING 1`;
  if (added.length === 0) return false;
  await recordItemUnlockInTx(q, userId, productId, sourceRef);
  return true;
}

/** The season_tier grant: its grade is the peak tier (1 = Academy … 11 = GOAT), written by the season close only. */
export const SEASON_TIER_BADGE = 'season_tier';
/** A tier's key in season_tier earn paths ('Key Player' → 'key_player', 'GOAT' → 'goat'). */
export const seasonTierKey = (grade: number): string | null => TIER_NAMES[grade - 1]?.toLowerCase().replace(/[^a-z0-9]+/g, '_') ?? null;

/** Does this badge grant (key, scope, grade) earn the item? A season_tier grant earns exactly its tier's item. */
export async function badgeEarns(q: Q, earn: EarnPath, badgeKey: string, scopeKey: string, grade: number): Promise<boolean> {
  if (earn.source === 'season_tier') return badgeKey === SEASON_TIER_BADGE && seasonTierKey(grade) === earn.tier;
  if (earn.source !== 'badge' || earn.badge !== badgeKey || grade < earn.grade) return false;
  return earn.season === undefined || scopeInSeason(q, scopeKey, earn.season);
}

/**
 * Called by the badge writer after a grant is created or rises a grade, in its transaction: grants every item that
 * grade earns. Off until Season 3 items are on (the Earn row's read catches up anyone who earned it meanwhile).
 */
export async function grantItemsForBadgeInTx(q: Q, userId: string, grant: { id: string; badgeKey: string; scopeKey: string; grade: number }): Promise<string[]> {
  if (!config.SEASON3_ITEMS_ENABLED) return [];
  // Everything here, the catalogue and season-window reads included, runs inside a savepoint: a failed lookup or item
  // write never takes the badge grant down with it (the Earn row's read hands the item over later).
  const work = async (w: Q) => {
    const granted: string[] = [];
    for (const product of await earnProducts(w)) {
      if (!(await badgeEarns(w, product.earn, grant.badgeKey, grant.scopeKey, grant.grade))) continue;
      if (await grantEarnedItemInTx(w, userId, product.id, `grant:${grant.id}`)) granted.push(product.slug);
    }
    return granted;
  };
  const tx = q as TransactionSql;
  if (typeof tx.savepoint !== 'function') return work(q);
  try {
    return (await tx.savepoint((sp) => work(sp as unknown as Q))) as string[];
  } catch (error) {
    logger.warn({ err: error, userId, grantId: grant.id }, 'Earned items not granted with the badge');
    return [];
  }
}

/** An account's ranked wins in season `n`: every ranked game together, people and computer opponents alike. */
export async function rankedWinsInSeason(q: Q, userId: string, n: number): Promise<number> {
  const [row] = await db(q)<Array<{ wins: number }>>`
    SELECT COALESCE(SUM(r.wins), 0)::int AS wins
    FROM game_ratings r JOIN seasons s ON s.id = r.season_id
    WHERE r.subject_id = ${userId} AND r.subject_kind = 'user' AND s.number = ${n}`;
  return row?.wins ?? 0;
}

/** The receipt of a season's ranked-wins item: one per member, item and season. */
export const rankedWinsRef = (season: number): string => `ranked_wins:s${season}`;

/**
 * Called by the rank settlement after an account's ranked win is saved, in its transaction: grants every item whose
 * ranked-wins goal for that season the account has now reached. A savepoint, like the badge hook: a failure here never
 * takes the settlement down (the Earn row's read hands the item over later). Accounts only; computer players never.
 */
export async function grantItemsForRankedWinsInTx(q: Q, userId: string, seasonId: number): Promise<string[]> {
  if (!config.SEASON3_ITEMS_ENABLED) return [];
  const work = async (w: Q) => {
    const products = (await earnProducts(w)).filter((p) => p.earn.source === 'ranked_wins');
    if (products.length === 0) return [];
    const [season] = await db(w)<Array<{ number: number }>>`SELECT number FROM seasons WHERE id = ${seasonId}`;
    if (!season) return [];
    const mine = products.filter((p) => p.earn.source === 'ranked_wins' && p.earn.season === season.number);
    if (mine.length === 0) return [];
    const wins = await rankedWinsInSeason(w, userId, season.number);
    const granted: string[] = [];
    for (const product of mine) {
      if (product.earn.source !== 'ranked_wins' || wins < product.earn.wins) continue;
      if (await grantEarnedItemInTx(w, userId, product.id, rankedWinsRef(season.number))) granted.push(product.slug);
    }
    return granted;
  };
  const tx = q as TransactionSql;
  if (typeof tx.savepoint !== 'function') return work(q);
  try {
    return (await tx.savepoint((sp) => work(sp as unknown as Q))) as string[];
  } catch (error) {
    logger.warn({ err: error, userId, seasonId }, 'Earned items not granted with the ranked win');
    return [];
  }
}

/** The receipt of a season's Road item: one per member, item and season. */
export const roadRef = (season: number): string => `road:s${season}`;

/**
 * For the season XP ledger (not built yet: the Road runs on placeholder XP), in its transaction after a level-up: grants
 * every Road item of that season at or below `level` and writes its earn receipt even when the member already holds it
 * (bought with the Season Pass), so a later refund of the pass never takes an item the member also earned.
 */
export async function grantRoadItemsForLevelInTx(q: Q, userId: string, season: number, level: number): Promise<string[]> {
  if (!config.SEASON3_ITEMS_ENABLED) return [];
  // Read now, not from the earn cache: the pass quotes the live catalogue, and a missed receipt would let a refund of
  // the pass take an item the member earned.
  const rows = await db(q)<Array<{ id: string; slug: string; metadata: Record<string, unknown> }>>`
    SELECT id, slug, metadata FROM store_products
    WHERE type = 'cosmetic' AND metadata->'earn'->>'source' = 'road' AND metadata->'earn'->>'season' = ${String(season)}
    ORDER BY id`;
  const granted: string[] = [];
  for (const row of rows) {
    const earn = itemMetaOf(row.metadata).earn;
    if (earn?.source !== 'road' || earn.level > level) continue;
    if (await grantEarnedItemInTx(q, userId, row.id, roadRef(season))) granted.push(row.slug);
  }
  return granted;
}
