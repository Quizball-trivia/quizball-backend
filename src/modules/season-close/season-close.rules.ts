import { config } from '../../core/config.js';
import { badgesMode } from '../badges/badges.definitions.js';
import { seasonTierKey } from '../items/items.grants.js';
import { TIER_NAMES, tierOf } from '../rank/rank.formula.js';

/**
 * Season close rules (docs/season3/PROGRESSION-SYSTEM.md §2.3, ECONOMY-V2-PRICES.md §3 "Season close",
 * BADGES-TITLES-FRAMES-BUILD-PLAN.md §3.4). Pure: the job (season-close.service.ts) reads and writes.
 * - Every placed human account gets, per placed ranked game, a season_tier grant (scope 'S<n>:<game>', grade = the
 *   season PEAK tier, 11 = GOAT) and that tier's season frame.
 * - Once per account: the season stamp (its best placed game) and coins by the best peak's band.
 */

export const CLOSE_POLICY_VERSION = 1;
export const GOAT_GRADE = TIER_NAMES.length;

/**
 * ECONOMY-V2 §3: placed 500 · 2nd band 1,000 · 3rd 2,000 · 4th 3,500 · top band 5,000, once per account. The docs do not
 * map the 11 tiers to the 5 bands; these cuts follow the tier metals (bronze 1–4, silver 5–8, gold 9–11), with GOAT alone
 * at the top (owner decision pending).
 */
export const CLOSE_COIN_BANDS = [
  { band: 'placed', fromGrade: 1, coins: 500 }, // Academy · Youth Prospect · Reserve · Bench
  { band: 'second', fromGrade: 5, coins: 1_000 }, // Rotation · Starting11
  { band: 'third', fromGrade: 7, coins: 2_000 }, // Key Player · Captain
  { band: 'fourth', fromGrade: 9, coins: 3_500 }, // World-Class · Legend
  { band: 'top', fromGrade: 11, coins: 5_000 }, // GOAT
] as const;
export type CoinBand = (typeof CLOSE_COIN_BANDS)[number]['band'];

export function coinBandOf(grade: number): { band: CoinBand; coins: number } {
  let pick: (typeof CLOSE_COIN_BANDS)[number] = CLOSE_COIN_BANDS[0];
  for (const b of CLOSE_COIN_BANDS) if (grade >= b.fromGrade) pick = b;
  return { band: pick.band, coins: pick.coins };
}

/** The peak's tier as a grade: 1 = Academy … 11 = GOAT. */
export const gradeOfPeak = (gameKey: string, peakRp: number): number => TIER_NAMES.indexOf(tierOf(gameKey, peakRp)) + 1;

export const tierScope = (seasonNumber: number, gameKey: string): string => `S${seasonNumber}:${gameKey}`;
export const frameSlugOf = (grade: number): string | null => {
  const key = seasonTierKey(grade);
  return key ? `avatar_frame_season_${key}` : null;
};

export interface Placement { gameKey: string; peakRp: number; finalRp: number; grade: number }

/** The placement the stamp and the coins go by: highest peak tier, then highest peak RP, then the game key. */
export function bestPlacement<T extends Placement>(placements: readonly T[]): T | null {
  let best: T | null = null;
  for (const p of placements) {
    if (!best || p.grade > best.grade || (p.grade === best.grade && (p.peakRp > best.peakRp || (p.peakRp === best.peakRp && p.gameKey < best.gameKey)))) best = p;
  }
  return best;
}

/**
 * The switches a close needs, each with whether it is on: the rank layer (some ranked game configured), Season 3
 * rewards (the coins), Season 3 items (the frames) and badges written (the season_tier grant is the frame's stamp).
 */
export function closeFlags(): Array<{ flag: string; on: boolean }> {
  return [
    { flag: 'SEASON3_RANKED_GAMES (at least one game)', on: config.SEASON3_RANKED_GAMES.length > 0 },
    { flag: 'SEASON3_REWARDS_ENABLED', on: config.SEASON3_REWARDS_ENABLED },
    { flag: 'SEASON3_ITEMS_ENABLED', on: config.SEASON3_ITEMS_ENABLED },
    { flag: 'SEASON3_BADGES_ENABLED (shadow or on)', on: badgesMode() !== 'off' },
  ];
}
