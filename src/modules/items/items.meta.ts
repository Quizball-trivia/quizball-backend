import { z } from 'zod';

/**
 * Season 3 item rarity and how an item is acquired (docs/season3/ITEM-RARITY-AND-EARNING.md, owner decisions 12-01).
 * Read from store_products.metadata (migration 20261202100010): the catalogue rows are the one rule list, so the
 * purchase guards, the store's Earn row and the grants all read the same fields.
 */

export const ITEM_RARITIES = ['starter', 'common', 'rare', 'epic', 'legendary', 'iconic'] as const;
export type ItemRarity = (typeof ITEM_RARITIES)[number];

export const ITEM_ACQUIRE = ['buy', 'earn', 'both'] as const;
export type ItemAcquire = (typeof ITEM_ACQUIRE)[number];

const season = z.number().int().positive();
export const earnPathSchema = z.discriminatedUnion('source', [
  z.object({ source: z.literal('badge'), badge: z.string().min(1).max(64), grade: z.number().int().min(1).max(10), season: season.optional(), store: z.boolean().default(true) }),
  z.object({ source: z.literal('road'), level: z.number().int().min(1).max(200), season, store: z.boolean().default(true) }),
  z.object({ source: z.literal('season_tier'), tier: z.string().min(1).max(32), store: z.boolean().default(false) }),
  z.object({ source: z.literal('event'), event: z.string().min(1).max(64), place: z.number().int().min(1).max(10), store: z.boolean().default(false) }),
  // Ranked wins in one season, every ranked game together, against people or computer players (game_ratings.wins).
  z.object({ source: z.literal('ranked_wins'), wins: z.number().int().min(1).max(100_000), season, store: z.boolean().default(true) }),
]);
export type EarnPath = z.infer<typeof earnPathSchema>;

/**
 * Cash products (by chestId) that may carry an item no one can buy for coins: the season's Legendary (owner 12-01),
 * everything in the Toxic Cards (owner 12-30: money only), and what a Star Pack holds (`star_packs`: the one pack its
 * `pack` names; since 12-31 that pack itself costs coins, its items still never one by one).
 */
export const BUY_VIA = ['season_set', 'toxic_cards', 'star_packs'] as const;
export type BuyVia = (typeof BUY_VIA)[number];

export interface ItemMeta {
  rarity: ItemRarity | null;
  acquire: ItemAcquire;
  earn: EarnPath | null;
  buyVia: BuyVia | null;
  season: number | null;
}

const isRarity = (value: unknown): value is ItemRarity => typeof value === 'string' && (ITEM_RARITIES as readonly string[]).includes(value);

/** What a product row says about itself. A reward-only row is earn-only even without `acquire` (rows older than it). */
export function itemMetaOf(raw: unknown): ItemMeta {
  const m = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const earn = m.earn === undefined ? null : earnPathSchema.safeParse(m.earn);
  const acquire = m.rewardOnly === true ? 'earn' : (ITEM_ACQUIRE as readonly unknown[]).includes(m.acquire) ? (m.acquire as ItemAcquire) : 'buy';
  return {
    rarity: isRarity(m.rarity) ? m.rarity : null,
    acquire,
    earn: earn?.success ? earn.data : null,
    buyVia: (BUY_VIA as readonly unknown[]).includes(m.buyVia) ? (m.buyVia as BuyVia) : null,
    season: typeof m.season === 'number' && Number.isInteger(m.season) ? m.season : null,
  };
}

/** Coins can buy it: not earn-only, not tied to a cash product. */
export const coinBuyable = (meta: ItemMeta): boolean => meta.acquire !== 'earn' && meta.buyVia === null;

/** Shown in the store's Earn row (rank results and events stay in the cabinet and on the Road). */
export const inEarnRow = (meta: ItemMeta): boolean => (meta.acquire === 'earn' || meta.acquire === 'both') && meta.earn !== null && meta.earn.store;
