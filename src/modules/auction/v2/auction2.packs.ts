import { POSITION_GROUPS } from '../auction.constants.js';
import type { AuctionFootballer, PositionGroup } from '../auction.types.js';
import { AUCTION2_MIN_PLAYER_COST } from './auction2.constants.js';
import type { Auction2Position } from './auction2.positions.js';
import type { Auction2CardPool } from './auction2.types.js';

/**
 * Packs: a hand-built list of footballers, one pack per match. A pack only
 * decides who is in; the rating belongs to the player and is the same in
 * every pack. The pack picks which of his two ratings its cards use. Pure.
 */

/**
 * 'prime' = everyone at his best sustained level; 'today' = everyone as he is now.
 * 'mixed' = a retired player at his prime; a player still playing as he is now, and
 * when he is clearly past his best he has a second card, at his prime. One match
 * sees one of the two.
 */
export type Auction2RatingBasis = 'prime' | 'today' | 'mixed';
/** Which of a footballer's two ratings one card shows. On every lot and squad card. */
export type Auction2CardVersion = 'prime' | 'today';
/** How far below his prime a player still playing must be to get a prime card of his own. */
export const AUCTION2_PRIME_CARD_GAP = 3;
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
  /** False when his card as he is today does not belong in this pack. */
  todayCard: boolean;
  /** The exact position he is known for and others he also plays, when on file. */
  position?: Auction2Position | null;
  altPositions?: readonly Auction2Position[];
}

type RatedRow = Pick<Auction2PackCardRow, 'primeRating' | 'todayRating'> & Partial<Pick<Auction2PackCardRow, 'todayCard'>>;

/** The cards a footballer has in a pack, current form first. Only a player still playing has a rating for today. */
export function packCardsOf(row: RatedRow, basis: Auction2RatingBasis): { version: Auction2CardVersion; rating: number }[] {
  const prime = row.primeRating === null ? null : { version: 'prime' as const, rating: row.primeRating };
  const today = row.todayRating === null ? null : { version: 'today' as const, rating: row.todayRating };
  if (basis === 'prime') return prime ? [prime] : [];
  if (basis === 'today') return today ? [today] : [];
  // His card as he is today belongs only where he plays today (not in a Champions League pack from another continent).
  const current = today && row.todayCard !== false ? today : null;
  if (!current) return prime ? [prime] : [];
  if (prime && prime.rating - current.rating >= AUCTION2_PRIME_CARD_GAP) return [current, prime];
  return [current];
}

/** The rating a pack plays a footballer at when nothing chooses between his cards, or null when he has none (and so cannot be drawn). */
export function packRatingOf(row: RatedRow, basis: Auction2RatingBasis): number | null {
  return packCardsOf(row, basis)[0]?.rating ?? null;
}

/**
 * Chooses between a player's two cards for one match: the same answer every time
 * the match asks, so the pool can be rebuilt between lots.
 */
export function primeCardPicker(matchId: string): (footballPlayerId: string) => boolean {
  return (footballPlayerId) => {
    let hash = 2166136261;
    for (const char of `${matchId}|${footballPlayerId}`) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
    // Mix the bits: ids that differ only in their last characters must not all get the same answer.
    hash ^= hash >>> 16;
    hash = Math.imul(hash, 0x85ebca6b);
    hash ^= hash >>> 13;
    hash = Math.imul(hash, 0xc2b2ae35);
    hash ^= hash >>> 16;
    return (hash & 1) === 1;
  };
}

export function buildPackPool(
  rows: readonly Auction2PackCardRow[],
  basis: Auction2RatingBasis,
  /** For a player with two cards: true plays his prime one. Without it, his current one. */
  prefersPrime: (footballPlayerId: string) => boolean = () => false
): Auction2CardPool {
  const pool: Record<PositionGroup, AuctionFootballer[]> = { GK: [], DEF: [], MID: [], FWD: [] };
  const seen = new Set<string>();
  for (const row of rows) {
    const cards = packCardsOf(row, basis);
    const card = cards.length > 1 && prefersPrime(row.footballPlayerId) ? cards[1] : cards[0];
    if (!card || row.positionGroup === null || !POSITION_GROUPS.includes(row.positionGroup)) continue;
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
      position: row.position ?? null,
      altPositions: row.altPositions ?? [],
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
