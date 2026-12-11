import { z } from 'zod';
import { POSITION_GROUPS } from '../auction.constants.js';
import type { AuctionFootballer, PositionGroup } from '../auction.types.js';
import { AUCTION2_FORMATIONS } from '../auction.constants.js';
import {
  AUCTION2_MIN_PLAYER_COST,
  AUCTION2_SEAT_COUNT,
} from './auction2.constants.js';
import { ageOn, rateAuctionPlayer } from './auction2.ratings.js';
import type { Auction2CardPool } from './auction2.types.js';

/**
 * Categories: a saved filter over the footballer pool. One match draws every
 * lot from one category. Pure — the repo fetches candidate rows, this decides
 * who is in and what he is rated.
 */

export const auction2CategoryFiltersSchema = z.object({
  leagues: z.array(z.string().min(1)).max(50).optional(),
  nationalities: z.array(z.string().min(1)).max(250).optional(),
  minRating: z.number().int().min(40).max(99).optional(),
  maxRating: z.number().int().min(40).max(99).optional(),
  includePlayerIds: z.array(z.string().uuid()).max(5000).optional(),
  excludePlayerIds: z.array(z.string().uuid()).max(5000).optional(),
}).strict().refine(
  (filters) => filters.minRating === undefined || filters.maxRating === undefined || filters.minRating <= filters.maxRating,
  { message: 'minRating must not be above maxRating' }
);

export type Auction2CategoryFilters = z.infer<typeof auction2CategoryFiltersSchema>;
export type Auction2CategoryKind = 'current' | 'season';
export type Auction2CategoryStatus = 'draft' | 'active' | 'archived';

export interface Auction2Category {
  id: string;
  slug: string;
  title: Record<string, string>;
  kind: Auction2CategoryKind;
  /** 2018 means 2018/19. Set exactly when kind is 'season'. */
  seasonStartYear: number | null;
  filters: Auction2CategoryFilters;
  status: Auction2CategoryStatus;
  inRankedRotation: boolean;
  sortOrder: number;
}

/**
 * One footballer as the repo returns him for a category: the player, plus the
 * season the category rates him on (the category's season, or his latest
 * recent one for a 'current' category; null when he has none).
 */
export interface Auction2CandidateRow {
  footballPlayerId: string;
  name: string;
  imageUrl: string | null;
  positionGroup: PositionGroup;
  currentClub: string | null;
  nationality: string | null;
  dateOfBirth: string | Date | null;
  currentValueEur: number | null;
  peakValueEur: number | null;
  /** Stored rating of the player today (HQ or seed); null = use the formula. */
  auctionRating: number | null;
  season: {
    seasonStartYear: number;
    leagueName: string;
    age: number | null;
    apps: number;
    goals: number;
    assists: number | null;
    minutes: number;
    cleanSheets: number | null;
    valueEur: number | null;
    /** Stored rating of that season; null = use the formula. */
    rating: number | null;
  } | null;
}

/** The rating a category plays a candidate at, or null when he cannot be rated (and so cannot be drawn). */
export function categoryRatingOf(
  row: Auction2CandidateRow,
  kind: Auction2CategoryKind,
  now: Date
): number | null {
  const season = row.season;
  const seasonInput = season
    ? { apps: season.apps, minutes: season.minutes, goals: season.goals, assists: season.assists, cleanSheets: season.cleanSheets }
    : null;
  if (kind === 'season') {
    if (!season) return null;
    if (season.rating !== null) return season.rating;
    return rateAuctionPlayer({
      position: row.positionGroup,
      valueEur: season.valueEur,
      peakValueEur: row.peakValueEur,
      age: season.age,
      season: seasonInput,
    })?.total ?? null;
  }
  if (row.auctionRating !== null) return row.auctionRating;
  return rateAuctionPlayer({
    position: row.positionGroup,
    valueEur: row.currentValueEur,
    peakValueEur: row.peakValueEur,
    age: ageOn(row.dateOfBirth, now),
    season: seasonInput,
  })?.total ?? null;
}

export function matchesCategory(
  row: Auction2CandidateRow,
  rating: number,
  filters: Auction2CategoryFilters
): boolean {
  if (filters.includePlayerIds && !filters.includePlayerIds.includes(row.footballPlayerId)) return false;
  if (filters.excludePlayerIds?.includes(row.footballPlayerId)) return false;
  if (filters.minRating !== undefined && rating < filters.minRating) return false;
  if (filters.maxRating !== undefined && rating > filters.maxRating) return false;
  if (filters.nationalities?.length) {
    if (!row.nationality || !filters.nationalities.includes(row.nationality)) return false;
  }
  if (filters.leagues?.length) {
    if (!row.season || !filters.leagues.includes(row.season.leagueName)) return false;
  }
  return true;
}

export function buildCategoryPool(
  rows: readonly Auction2CandidateRow[],
  category: Pick<Auction2Category, 'kind' | 'filters'>,
  now: Date,
  leagueLabel: (slug: string) => string = (slug) => slug
): Auction2CardPool {
  const pool: Record<PositionGroup, AuctionFootballer[]> = { GK: [], DEF: [], MID: [], FWD: [] };
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.footballPlayerId)) continue;
    if (!POSITION_GROUPS.includes(row.positionGroup)) continue;
    const rating = categoryRatingOf(row, category.kind, now);
    if (rating === null || !matchesCategory(row, rating, category.filters)) continue;
    seen.add(row.footballPlayerId);
    pool[row.positionGroup].push({
      id: row.footballPlayerId,
      name: row.name,
      positionGroup: row.positionGroup,
      rating,
      trueValue: row.currentValueEur ?? 0,
      startingPrice: AUCTION2_MIN_PLAYER_COST,
      imageUrl: row.imageUrl,
      // A season category shows the player as he was; today's club would be wrong for it.
      currentClub: category.kind === 'current' ? row.currentClub : null,
      nationality: row.nationality,
      league: row.season ? leagueLabel(row.season.leagueName) : null,
    });
  }
  return pool;
}

export type Auction2PoolCounts = Record<PositionGroup, number>;

export function poolCounts(pool: Auction2CardPool): Auction2PoolCounts {
  return {
    GK: pool.GK?.length ?? 0,
    DEF: pool.DEF?.length ?? 0,
    MID: pool.MID?.length ?? 0,
    FWD: pool.FWD?.length ?? 0,
  };
}

/** What a category needs per position so four full squads never meet an academy filler. */
export const AUCTION2_MIN_POOL: Auction2PoolCounts = {
  // Every manager may pick the formation that needs the most of a position.
  GK: Math.max(...AUCTION2_FORMATIONS.map((formation) => formation.required.GK)) * AUCTION2_SEAT_COUNT,
  DEF: Math.max(...AUCTION2_FORMATIONS.map((formation) => formation.required.DEF)) * AUCTION2_SEAT_COUNT,
  MID: Math.max(...AUCTION2_FORMATIONS.map((formation) => formation.required.MID)) * AUCTION2_SEAT_COUNT,
  FWD: Math.max(...AUCTION2_FORMATIONS.map((formation) => formation.required.FWD)) * AUCTION2_SEAT_COUNT,
};

/** Positions where the category is too thin for a full match; empty means playable. */
export function poolShortfall(pool: Auction2CardPool): Partial<Auction2PoolCounts> {
  const counts = poolCounts(pool);
  const short: Partial<Auction2PoolCounts> = {};
  for (const position of POSITION_GROUPS) {
    if (counts[position] < AUCTION2_MIN_POOL[position]) short[position] = AUCTION2_MIN_POOL[position] - counts[position];
  }
  return short;
}

export function isPoolPlayable(pool: Auction2CardPool): boolean {
  return Object.keys(poolShortfall(pool)).length === 0;
}
