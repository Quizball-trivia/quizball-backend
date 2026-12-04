import { createHash, randomInt } from 'node:crypto';
import { sql } from '../../db/index.js';
import { normalizeCountryCode } from '../../core/country.js';
import { coinBuyable, itemMetaOf } from '../items/items.meta.js';
import { placeOf, type CollectionSlot } from '../profile-items/collection.js';

/**
 * Store crates (owner 12-04, "make it like in CS2"): one random store item per open, the possible items and odds
 * published before buying, duplicates paid back in coins. Season 3 + SEASON3_CRATES_ENABLED only.
 * A crate's `version` changes whenever its price, odds, duplicate coins or items (with their tiers) change; an open
 * names the version it was shown, and a stale one is refused before any coins move. `crateContentsHash` is pinned per
 * version in tests/store/crates.test.ts, so a changed definition without a version bump fails there.
 */
export type CrateRarity = 'common' | 'rare' | 'epic' | 'legendary';
export const CRATE_RARITIES: readonly CrateRarity[] = ['common', 'rare', 'epic', 'legendary'];

export interface CrateItemDef {
  slug: string;
  /** The tier this item is published under; the product's own rarity must agree, or the crate is off. */
  rarity: CrateRarity;
}

export interface CrateDef {
  id: string;
  version: number;
  name: Record<string, string>;
  price: number;
  /** The fixed contents, like a CS2 case's collection. Every one must be live and in its tier, or the crate is off. */
  items: readonly CrateItemDef[];
  /** Percent per rarity; sums to 100. */
  odds: Record<CrateRarity, number>;
  duplicateCoins: number;
}

const c = (rarity: CrateRarity, ...slugs: string[]): CrateItemDef[] => slugs.map((slug) => ({ slug, rarity }));

export const CRATES: readonly CrateDef[] = [
  {
    // Matchday: balls, celebrations, card moves.
    id: 'kickoff', version: 2, name: { en: 'Kickoff Crate' }, price: 300, odds: { common: 80, rare: 16, epic: 3.5, legendary: 0.5 }, duplicateCoins: 100,
    items: [
      ...c('common', 'zm_ball_pixels18', 'zm_ball_streaks16', 'zm_ball_white74', 'zm_cel_aeroplane', 'zm_cel_robot', 'card_anim_keepy_ups'),
      ...c('rare', 'zm_ball_aztec86', 'zm_cel_samba', 'card_anim_rabona_lift'),
      ...c('epic', 'zm_ball_flame02', 'zm_cel_sky'),
      ...c('legendary', 'zm_ball_goldfinal06'),
    ],
  },
  {
    // The terraces: frames, tifos, a stadium.
    id: 'derby', version: 2, name: { en: 'Derby Crate' }, price: 750, odds: { common: 60, rare: 30, epic: 8.5, legendary: 1.5 }, duplicateCoins: 250,
    items: [
      ...c('common', 'profile_frame_kit_spain', 'profile_frame_kit_italy', 'zm_tifo_hoops', 'zm_tifo_scarf_wall'),
      ...c('rare', 'profile_frame_england', 'profile_frame_kit_brazil', 'zm_tifo_inferno', 'zm_tifo_twelfth_man'),
      ...c('epic', 'zm_tifo_giant_scarf', 'profile_frame_argentina', 'profile_stadium_istanbul'),
      ...c('legendary', 'zm_tifo_lions_cup'),
    ],
  },
  {
    // The big night: boots, a jersey, stadiums.
    id: 'final', version: 2, name: { en: 'Final Crate' }, price: 1500, odds: { common: 0, rare: 70, epic: 25, legendary: 5 }, duplicateCoins: 500,
    items: [
      ...c('rare', 'zm_ball_silversweep04', 'card_anim_groove', 'profile_frame_world', 'zm_cel_cradle'),
      ...c('epic', 'avatar_boots_phenomenon_98', 'avatar_boots_champagne_02', 'profile_stadium_lisbon'),
      ...c('legendary', 'avatar_boots_golden_night_22', 'avatar_jersey_gold_champion', 'profile_stadium_madrid'),
    ],
  },
];
export const CRATE_BY_ID = new Map(CRATES.map((crate) => [crate.id, crate]));

/** What a version promises (price, odds, duplicate coins, items in order with their tiers), as a sha256 hex. */
export function crateContentsHash(crate: CrateDef): string {
  const canonical = JSON.stringify({
    price: crate.price,
    odds: CRATE_RARITIES.map((r) => [r, crate.odds[r]]),
    duplicateCoins: crate.duplicateCoins,
    items: crate.items.map((i) => [i.slug, i.rarity]),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/** Paid random items are refused here (Belgium: gambling law; Netherlands: kept off by choice). */
export const CRATE_BLOCKED_COUNTRIES: ReadonlySet<string> = new Set(['BE', 'NL']);

export type CrateCountryCheck = 'ok' | 'blocked' | 'unknown';
/**
 * Blocked when the account's country OR the trusted request country is on the list. With neither known the member is
 * refused (we can't tell); one known, unblocked country is enough.
 */
export function crateCountryCheck(account: string | null | undefined, request: string | null | undefined): CrateCountryCheck {
  const a = normalizeCountryCode(account);
  const r = normalizeCountryCode(request);
  if ((a && CRATE_BLOCKED_COUNTRIES.has(a)) || (r && CRATE_BLOCKED_COUNTRIES.has(r))) return 'blocked';
  return a || r ? 'ok' : 'unknown';
}

const IN_CRATES: ReadonlySet<CollectionSlot> = new Set(['frame', 'jersey', 'kit', 'ball', 'celebration', 'card_animation', 'tifo', 'stadium']);

export interface CrateProduct {
  id: string;
  slug: string;
  type: 'cosmetic' | 'avatar';
  name: Record<string, string> | null;
  price: number;
  rarity: CrateRarity;
  slot: CollectionSlot;
  part: string;
  itemId: string;
}

/** The store's coin-price bands (web `rarityOfPrice`). */
function rarityOfPrice(price: number): CrateRarity | null {
  if (price < 1500) return null;
  if (price < 3000) return 'common';
  if (price < 5000) return 'rare';
  if (price < 8000) return 'epic';
  return 'legendary';
}

/** Active, coin-sold store items only: never earned, bundle-only, cash-only, free, starter or iconic items. */
export function toCrateProduct(row: { id: string; slug: string; type: string; name: Record<string, string> | null; metadata: Record<string, unknown>; is_active: boolean; price_cents: number }): CrateProduct | null {
  if (!row.is_active || (row.type !== 'cosmetic' && row.type !== 'avatar')) return null;
  const place = placeOf({ type: row.type, metadata: row.metadata });
  if (!place || !IN_CRATES.has(place.slot)) return null;
  const meta = itemMetaOf(row.metadata);
  if (!coinBuyable(meta) || meta.earn || !Number.isInteger(row.price_cents) || row.price_cents <= 0) return null;
  const r = meta.rarity ?? rarityOfPrice(row.price_cents);
  if (r !== 'common' && r !== 'rare' && r !== 'epic' && r !== 'legendary') return null;
  return { id: row.id, slug: row.slug, type: row.type, name: row.name, price: row.price_cents, rarity: r, slot: place.slot, part: place.part, itemId: place.itemId };
}

export type CratePool = Record<CrateRarity, CrateProduct[]>;

type Q = typeof sql;
/** Every crate-eligible product named by any crate, by slug. */
export async function loadCrateProducts(q: Q = sql): Promise<Map<string, CrateProduct>> {
  const slugs = [...new Set(CRATES.flatMap((crate) => crate.items.map((i) => i.slug)))];
  const rows = await q<Array<{ id: string; slug: string; type: string; name: Record<string, string> | null; metadata: Record<string, unknown>; is_active: boolean; price_cents: number }>>`
    SELECT id, slug, type, name, metadata, is_active, price_cents FROM store_products WHERE slug = ANY(${slugs})`;
  const out = new Map<string, CrateProduct>();
  for (const row of rows) {
    const p = toCrateProduct(row);
    if (p) out.set(p.slug, p);
  }
  return out;
}

/**
 * A crate's contents by rarity, in its listed order; null when any listed item is gone, no longer sold for coins, or
 * its own rarity disagrees with the tier the crate publishes it under.
 */
export function crateContents(crate: CrateDef, products: ReadonlyMap<string, CrateProduct>): CratePool | null {
  const pool: CratePool = { common: [], rare: [], epic: [], legendary: [] };
  for (const { slug, rarity } of crate.items) {
    const p = products.get(slug);
    if (!p || p.rarity !== rarity) return null;
    pool[rarity].push(p);
  }
  return pool;
}

/**
 * Offered only when every listed item is live, every rarity it promises has items and none it gives 0% to does
 * (no silent rescaling of the odds, no item that can never drop).
 */
export const crateAvailable = (crate: CrateDef, pool: CratePool | null): pool is CratePool =>
  !!pool && CRATE_RARITIES.every((r) => (crate.odds[r] > 0) === (pool[r].length > 0));

/** Each item's chance in percent: its rarity's odds shared equally by the items in that rarity. */
export const itemChance = (crate: CrateDef, pool: CratePool, r: CrateRarity): number =>
  pool[r].length ? crate.odds[r] / pool[r].length : 0;

const SCALE = 1_000_000;
/** One draw with the crypto RNG: a rarity by the published odds, then an item uniformly within it. */
export function drawPrize(crate: CrateDef, pool: CratePool, rand: (max: number) => number = randomInt): { prize: CrateProduct; roll: number } {
  const ticks = rand(SCALE);
  let edge = 0;
  for (const r of CRATE_RARITIES) {
    edge += Math.round(crate.odds[r] * (SCALE / 100));
    if (ticks < edge && crate.odds[r] > 0) {
      const items = pool[r];
      return { prize: items[rand(items.length)]!, roll: ticks / SCALE };
    }
  }
  // Rounding left a sliver at the top: the rarest promised tier takes it.
  const last = [...CRATE_RARITIES].reverse().find((r) => crate.odds[r] > 0)!;
  return { prize: pool[last][rand(pool[last].length)]!, roll: ticks / SCALE };
}
