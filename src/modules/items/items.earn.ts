import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { BADGE_BY_KEY } from '../badges/badges.definitions.js';
import { distinctBadgeCount, gameDays, isEarner, streakFacts } from '../badges/badges.derived.js';
import { isSeason3ItemsEnabled } from '../store/game-items.js';
import { badgeEarns, earnProducts, grantEarnedItemInTx, rankedWinsInSeason, rankedWinsRef, scopeInSeason, type EarnProduct } from './items.grants.js';
import { inEarnRow, itemMetaOf, type EarnPath, type ItemAcquire, type ItemRarity } from './items.meta.js';
import { ownedShares, type OwnedShare } from './items.ownership.js';
import { isValidTimeZone, localDay } from '../rewards/rewards.rules.js';
import { ROAD_LAUNCH_SLUGS } from '../season-road/road.definitions.js';
import { roadItemsLive } from '../season-road/season-road.flags.js';

/**
 * The store's Earn row: every item a player can earn (not buy), the path, the viewer's progress and the owned share.
 * Progress comes from the honours' own counters (streak, games played, badge counters, cabinet count); nothing new is
 * counted for items. Reading it also hands over any item the viewer has already earned but doesn't hold yet (earned
 * before items were switched on, or before the item existed).
 */

export interface EarnItem {
  slug: string;
  type: 'cosmetic' | 'avatar';
  /** Store slot: ball / celebration / tifo / card_animation / frame (cosmetics) or the avatar slot (jersey, socks…). */
  slot: string;
  /** cosmetic itemId or avatarPartId. */
  itemId: string;
  name: Record<string, string>;
  rarity: ItemRarity | null;
  acquire: ItemAcquire;
  buyVia: string | null;
  season: number | null;
  path: { source: EarnPath['source']; badge?: string; grade?: number; target: number | null; level?: number; wins?: number; season?: number };
  owned: boolean;
  progress: { current: number; target: number } | null;
  ownedShare: OwnedShare | null;
}

const daysInMonth = (y: number, m0: number) => new Date(Date.UTC(y, m0 + 1, 0)).getUTCDate();

/** The viewer's counters, read once per request and only those a listed path needs. */
function progressReader(userId: string) {
  const memo = new Map<string, Promise<number | null>>();
  const once = (key: string, read: () => Promise<number | null>) => {
    if (!memo.has(key)) memo.set(key, read().catch((error: unknown) => { logger.warn({ err: error, userId, key }, 'Earn progress not read'); return null; }));
    return memo.get(key)!;
  };
  const days = () => gameDays(sql, userId);
  let monthMemo: Promise<{ today: string; played: number; playedBeforeToday: number } | null> | null = null;
  const monthToDate = () => {
    monthMemo ??= (async () => {
      const [profile] = await sql<Array<{ time_zone: string }>>`SELECT time_zone FROM reward_profiles WHERE user_id = ${userId}`;
      const zone = profile && isValidTimeZone(profile.time_zone) ? profile.time_zone : 'UTC';
      const today = localDay(new Date(), zone);
      const [row] = await sql<Array<{ played: number; before: number }>>`
        SELECT COUNT(DISTINCT local_day)::int AS played, COUNT(DISTINCT local_day) FILTER (WHERE local_day < ${today}::date)::int AS before
        FROM reward_matchdays
        WHERE user_id = ${userId} AND local_day >= date_trunc('month', ${today}::date)::date AND local_day <= ${today}::date`;
      return { today, played: row?.played ?? 0, playedBeforeToday: row?.before ?? 0 };
    })().catch((error: unknown) => {
      logger.warn({ err: error, userId }, 'Earn progress not read');
      return null;
    });
    return monthMemo;
  };
  return async (earn: EarnPath): Promise<{ current: number; target: number } | null> => {
    if (earn.source === 'ranked_wins') {
      const n = await once(`ranked_wins:${earn.season}`, () => rankedWinsInSeason(sql, userId, earn.season));
      return n === null ? null : { current: Math.min(n, earn.wins), target: earn.wins };
    }
    if (earn.source !== 'badge') return null;
    const def = BADGE_BY_KEY.get(earn.badge);
    const target = def?.thresholds[earn.grade - 1];
    if (!def || target === undefined) return null;
    switch (earn.badge) {
      case 'all_rounder': {
        const n = await once('games', async () => (await days()).size);
        return n === null ? null : { current: Math.min(n, target), target };
      }
      case 'mastery': {
        const n = await once('mastery', async () => Math.max(0, ...(await days()).values()));
        return n === null ? null : { current: Math.min(n, target), target };
      }
      case 'on_fire': {
        const n = await once('streak', async () => (await streakFacts(sql, userId)).best);
        return n === null ? null : { current: Math.min(n, target), target };
      }
      case 'cabinet': {
        const n = await once('cabinet', () => distinctBadgeCount(sql, userId));
        return n === null ? null : { current: Math.min(n, target), target };
      }
      case 'ever_present': {
        // This month so far, in the member's own day (their Matchday zone): every day played through today counts; a
        // day missed before today, or a month that isn't wholly in the item's season, moves the goal to next month.
        const month = await monthToDate();
        if (!month) return null;
        const { today, played, playedBeforeToday } = month;
        const y = Number(today.slice(0, 4));
        const m0 = Number(today.slice(5, 7)) - 1;
        const dayOfMonth = Number(today.slice(8, 10));
        if (earn.season !== undefined && !(await scopeInSeason(sql, `M:${today.slice(0, 7)}`, earn.season))) return { current: 0, target: daysInMonth(y, m0 + 1) };
        if (playedBeforeToday < dayOfMonth - 1) return { current: 0, target: daysInMonth(y, m0 + 1) };
        return { current: played, target: daysInMonth(y, m0) };
      }
      default: {
        if (def.source !== 'facts') return null;
        const n = await once(`counter:${earn.badge}`, async () => {
          const [row] = await sql<Array<{ n: number }>>`
            SELECT COALESCE(MAX(count), 0)::int AS n FROM badge_counters WHERE user_id = ${userId} AND badge_key = ${earn.badge}`;
          return row?.n ?? 0;
        });
        return n === null ? null : { current: Math.min(n, target), target };
      }
    }
  };
}

const slotOf = (p: EarnProduct): { slot: string; itemId: string } | null => {
  const m = p.metadata;
  if (p.type === 'cosmetic' && typeof m.slot === 'string' && typeof m.itemId === 'string') return { slot: m.slot, itemId: m.itemId };
  if (p.type === 'avatar' && typeof m.slot === 'string' && typeof m.avatarPartId === 'string') return { slot: m.slot, itemId: m.avatarPartId };
  return null;
};

/**
 * Hands over badge-earned items the member qualifies for and writes the receipt of every honour that earns one (one
 * per member, item and source, so a later reversal or audit sees each source); one transaction, safe to repeat. Only
 * missing receipts are written. Returns the slugs newly given now (not held before).
 */
async function reconcileBadgeItems(userId: string, products: EarnProduct[], owned: Set<string>): Promise<string[]> {
  const candidates = products.filter((p) => p.earn.source === 'badge');
  if (candidates.length === 0) return [];
  const grants = await sql<Array<{ id: string; badge_key: string; scope_key: string; grade: number }>>`
    SELECT id, badge_key, scope_key, grade FROM badge_grants
    WHERE user_id = ${userId} AND revoked_at IS NULL AND badge_key = ANY(${[...new Set(candidates.map((p) => (p.earn as { badge: string }).badge))]}::text[])`;
  if (grants.length === 0) return [];
  const have = new Set((await sql<Array<{ product_id: string; source_ref: string }>>`
    SELECT product_id, source_ref FROM item_grant_receipts WHERE user_id = ${userId} AND product_id = ANY(${candidates.map((p) => p.id)}::uuid[])`)
    .map((r) => `${r.product_id}|${r.source_ref}`));
  const due: Array<{ product: EarnProduct; grantId: string }> = [];
  for (const product of candidates) {
    for (const g of grants) {
      if (have.has(`${product.id}|grant:${g.id}`)) continue;
      if (await badgeEarns(sql, product.earn, g.badge_key, g.scope_key, g.grade)) due.push({ product, grantId: g.id });
    }
  }
  if (due.length === 0 || !(await isEarner(sql, userId))) return [];
  const granted: string[] = [];
  await sql.begin(async (tx) => {
    // The member's row first, as every badge writer takes it: grants for one member never interleave.
    await (tx as unknown as typeof sql)`SELECT 1 FROM users WHERE id = ${userId} FOR NO KEY UPDATE`;
    for (const { product, grantId } of due) {
      if (await grantEarnedItemInTx(tx, userId, product.id, `grant:${grantId}`) && !owned.has(product.id)) granted.push(product.slug);
    }
  });
  return [...new Set(granted)];
}

/** Hands over ranked-wins items the member has reached but doesn't hold (won before items were on, or a failed hook). */
async function reconcileRankedWinItems(userId: string, products: EarnProduct[], owned: Set<string>): Promise<string[]> {
  const due: EarnProduct[] = [];
  for (const product of products) {
    if (product.earn.source !== 'ranked_wins' || owned.has(product.id)) continue;
    if ((await rankedWinsInSeason(sql, userId, product.earn.season)) >= product.earn.wins) due.push(product);
  }
  if (due.length === 0 || !(await isEarner(sql, userId))) return [];
  const granted: string[] = [];
  await sql.begin(async (tx) => {
    await (tx as unknown as typeof sql)`SELECT 1 FROM users WHERE id = ${userId} FOR NO KEY UPDATE`;
    for (const product of due) {
      if (product.earn.source === 'ranked_wins' && (await grantEarnedItemInTx(tx, userId, product.id, rankedWinsRef(product.earn.season)))) granted.push(product.slug);
    }
  });
  return granted;
}

export async function listEarnItems(userId: string | null): Promise<{ items: EarnItem[]; granted: string[] }> {
  if (!isSeason3ItemsEnabled()) return { items: [], granted: [] };
  const products = (await earnProducts()).filter((p) => inEarnRow(itemMetaOf(p.metadata)) && slotOf(p));
  if (products.length === 0) return { items: [], granted: [] };
  const ids = products.map((p) => p.id);
  const [names, shares, ownedRows] = await Promise.all([
    sql<Array<{ id: string; name: Record<string, string> }>>`SELECT id, name FROM store_products WHERE id = ANY(${ids}::uuid[])`,
    ownedShares(),
    userId ? sql<Array<{ product_id: string }>>`SELECT product_id FROM user_inventory WHERE user_id = ${userId} AND product_id = ANY(${ids}::uuid[])` : Promise.resolve([]),
  ]);
  const owned = new Set(ownedRows.map((r) => r.product_id));
  const granted: string[] = [];
  if (userId) {
    try {
      const bySlug = new Map(products.map((p) => [p.slug, p.id]));
      for (const slug of [...(await reconcileBadgeItems(userId, products, owned)), ...(await reconcileRankedWinItems(userId, products, owned))]) {
        owned.add(bySlug.get(slug)!);
        granted.push(slug);
      }
    } catch (error) {
      logger.warn({ err: error, userId }, 'Earned items not reconciled');
    }
  }
  const nameOf = new Map(names.map((n) => [n.id, n.name ?? {}]));
  const progress = userId ? progressReader(userId) : null;
  // The Road's items (every one, the launch set and the older two) are listed while the Road is live; one already
  // held stays listed.
  const roadLive = roadItemsLive();
  const listed = products.filter((p) => roadLive || (p.earn.source !== 'road' && !ROAD_LAUNCH_SLUGS.has(p.slug)) || owned.has(p.id));
  const items = await Promise.all(listed.map(async (p): Promise<EarnItem> => {
    const meta = itemMetaOf(p.metadata);
    const where = slotOf(p)!;
    const earn = p.earn;
    const target = earn.source === 'badge' ? BADGE_BY_KEY.get(earn.badge)?.thresholds[earn.grade - 1] ?? null : earn.source === 'road' ? earn.level : earn.source === 'ranked_wins' ? earn.wins : null;
    const mine = owned.has(p.id);
    return {
      slug: p.slug,
      type: p.type as EarnItem['type'],
      slot: where.slot,
      itemId: where.itemId,
      name: nameOf.get(p.id) ?? {},
      rarity: meta.rarity,
      acquire: meta.acquire,
      buyVia: meta.buyVia,
      season: meta.season,
      path: {
        source: earn.source,
        target,
        ...(earn.source === 'badge' ? { badge: earn.badge, grade: earn.grade, ...(earn.season ? { season: earn.season } : {}) } : {}),
        ...(earn.source === 'road' ? { level: earn.level, season: earn.season } : {}),
        ...(earn.source === 'ranked_wins' ? { wins: earn.wins, season: earn.season } : {}),
      },
      owned: mine,
      progress: progress && !mine ? await progress(earn) : null,
      ownedShare: meta.acquire === 'earn' ? shares.get(p.id) ?? null : null,
    };
  }));
  return { items, granted };
}
