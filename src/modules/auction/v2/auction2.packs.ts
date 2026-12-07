import { POSITION_GROUPS } from '../auction.constants.js';
import type { AuctionFootballer, PositionGroup } from '../auction.types.js';
import { AUCTION2_MIN_PLAYER_COST } from './auction2.constants.js';
import type { Auction2CardPool } from './auction2.types.js';

/**
 * Packs: a hand-built list of footballers, one pack per match. A pack only
 * decides who is in; the rating belongs to the player and is the same in
 * every pack. The pack picks which of his two ratings its cards use. Pure.
 */

/**
 * 'prime' = everyone at his best sustained level; 'today' = everyone as he is now;
 * 'mixed' = a player still playing as he is now, a retired one at his prime.
 */
export type Auction2RatingBasis = 'prime' | 'today' | 'mixed';
/** Which of a footballer's two ratings one card shows. On every lot and squad card. */
export type Auction2CardVersion = 'prime' | 'today';
export type Auction2PackStatus = 'draft' | 'active' | 'archived';

export interface Auction2Pack {
  id: string;
  slug: string;
  title: Record<string, string>;
  ratingBasis: Auction2RatingBasis;
  status: Auction2PackStatus;
  inRankedRotation: boolean;
  sortOrder: number;
}

/** One footballer of a pack as the repo returns him. */
export interface Auction2PackCardRow {
  footballPlayerId: string;
  name: string;
  imageUrl: string | null;
  nationality: string | null;
  currentClub: string | null;
  /** The pack's override when set, else the player's own position; null when neither exists. */
  positionGroup: PositionGroup | null;
  primeRating: number | null;
  todayRating: number | null;
}

/** The rating a pack plays a footballer at, or null when he has none on that basis (and so cannot be drawn). */
export function packRatingOf(row: Pick<Auction2PackCardRow, 'primeRating' | 'todayRating'>, basis: Auction2RatingBasis): number | null {
  return packCardOf(row, basis)?.rating ?? null;
}

/** The version of a footballer a pack plays, with its rating. Only a player still playing has a rating for today. */
export function packCardOf(row: Pick<Auction2PackCardRow, 'primeRating' | 'todayRating'>, basis: Auction2RatingBasis): { version: Auction2CardVersion; rating: number } | null {
  if (basis !== 'prime' && row.todayRating !== null) return { version: 'today', rating: row.todayRating };
  if (basis !== 'today' && row.primeRating !== null) return { version: 'prime', rating: row.primeRating };
  return null;
}

export function buildPackPool(rows: readonly Auction2PackCardRow[], basis: Auction2RatingBasis): Auction2CardPool {
  const pool: Record<PositionGroup, AuctionFootballer[]> = { GK: [], DEF: [], MID: [], FWD: [] };
  const seen = new Set<string>();
  for (const row of rows) {
    const card = packCardOf(row, basis);
    if (card === null || row.positionGroup === null || !POSITION_GROUPS.includes(row.positionGroup)) continue;
    if (seen.has(row.footballPlayerId)) continue;
    seen.add(row.footballPlayerId);
    pool[row.positionGroup].push({
      id: row.footballPlayerId,
      name: row.name,
      positionGroup: row.positionGroup,
      rating: card.rating,
      trueValue: 0,
      startingPrice: AUCTION2_MIN_PLAYER_COST,
      imageUrl: row.imageUrl,
      // A prime card is the player at his peak: today's club would be the wrong one to show.
      currentClub: card.version === 'today' ? row.currentClub : null,
      nationality: row.nationality,
      league: null,
      version: card.version,
    });
  }
  return pool;
}

/**
 * The least a pack must hold to be played: four squads in the most demanding
 * formation at each position, with room left to pass on players.
 */
export const AUCTION2_PACK_MINIMUM: Record<PositionGroup, number> = { GK: 8, DEF: 28, MID: 28, FWD: 20 };

export type Auction2PackCounts = Record<PositionGroup, number>;

export function packCounts(pool: Auction2CardPool): Auction2PackCounts {
  return { GK: pool.GK?.length ?? 0, DEF: pool.DEF?.length ?? 0, MID: pool.MID?.length ?? 0, FWD: pool.FWD?.length ?? 0 };
}

/** Positions where the pack is too thin for a match; empty means playable. */
export function packShortfall(pool: Auction2CardPool): Partial<Auction2PackCounts> {
  const counts = packCounts(pool);
  const short: Partial<Auction2PackCounts> = {};
  for (const position of POSITION_GROUPS) {
    if (counts[position] < AUCTION2_PACK_MINIMUM[position]) short[position] = AUCTION2_PACK_MINIMUM[position] - counts[position];
  }
  return short;
}

export function isPackPlayable(pool: Auction2CardPool): boolean {
  return Object.keys(packShortfall(pool)).length === 0;
}

export const AUCTION2_PACK_TIERS = ['elite', 'good', 'normal', 'weak'] as const;
export type Auction2PackTier = (typeof AUCTION2_PACK_TIERS)[number];

/** Share of a pack in each tier, best first: about 20 / 40 / 55 / 35 of 150 cards. */
const TIER_SHARE: Record<Auction2PackTier, number> = { elite: 0.13, good: 0.27, normal: 0.37, weak: 0.23 };

/**
 * Tiers are relative to the pack: in a pack of famous players nobody is bad in
 * absolute terms, so "weak" means the weakest names of THIS pack. Ranked
 * within each position, so every position has its own stars and fillers.
 */
export function packTiers(pool: Auction2CardPool): Map<string, Auction2PackTier> {
  const tiers = new Map<string, Auction2PackTier>();
  for (const position of POSITION_GROUPS) {
    const cards = [...(pool[position] ?? [])].sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0) || a.id.localeCompare(b.id));
    let from = 0;
    let share = 0;
    for (const tier of AUCTION2_PACK_TIERS) {
      share += TIER_SHARE[tier];
      const to = tier === 'weak' ? cards.length : Math.round(cards.length * share);
      for (const card of cards.slice(from, to)) tiers.set(card.id, tier);
      from = Math.max(from, to);
    }
  }
  return tiers;
}
