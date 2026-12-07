import type { PositionGroup } from '../auction.types.js';

/**
 * The formula that seeds an Auction 2.0 rating. It is our own number, built
 * only from data we hold: what the market paid for the player, corrected for
 * the things a price tag gets wrong (age, position), then nudged by what he
 * actually did that season.
 *
 * The stored rating (`football_players.auction_rating`,
 * `player_season_snapshots.rating`) wins whenever it exists; an editor can
 * overwrite it in HQ. This formula fills the gaps, so a player the content
 * pipeline added yesterday is still playable today.
 */

export const AUCTION2_RATING_MIN = 45;
export const AUCTION2_RATING_MAX = 97;

export interface Auction2RatingInput {
  position: PositionGroup;
  /** Market value at the time being rated (the season's value, or today's). */
  valueEur: number | null;
  /** Career-high market value: the ceiling for the age correction. */
  peakValueEur?: number | null;
  /** Age at the time being rated. */
  age?: number | null;
  /** League season at the time being rated, when there is one. */
  season?: {
    apps: number;
    minutes: number;
    goals: number;
    assists: number | null;
    cleanSheets: number | null;
  } | null;
}

export interface Auction2RatingWhy {
  /** From market value, after the age and position corrections. */
  value: number;
  /** From that season's goals, assists or clean sheets. */
  output: number;
  /** From how much of the season he played. */
  minutes: number;
  total: number;
}

/**
 * The market pays less for the same quality in goal and at the back, so the
 * same price means a better player there.
 */
const POSITION_VALUE_FACTOR: Record<PositionGroup, number> = { GK: 2, DEF: 1.25, MID: 1, FWD: 1 };

/** Goalkeepers peak and fade about two years later than outfield players. */
const GK_AGE_SHIFT = 2;

/**
 * Undoes the age in a price. A teenager's value is mostly promise, so it
 * counts for less; a 34-year-old's value is a fraction of his worth on the
 * pitch, so it counts for more.
 */
const AGE_VALUE_FACTOR: readonly (readonly [age: number, factor: number])[] = [
  [20, 0.7], [21, 0.75], [22, 0.82], [23, 0.9], [24, 1], [28, 1],
  [29, 1.2], [30, 1.5], [31, 1.9], [32, 2.5], [33, 3.2], [34, 4], [35, 5], [36, 6],
];

function ageFactor(age: number | null | undefined, position: PositionGroup): number {
  if (age === null || age === undefined || !Number.isFinite(age)) return 1;
  const effective = position === 'GK' ? age - GK_AGE_SHIFT : age;
  const first = AGE_VALUE_FACTOR[0];
  const last = AGE_VALUE_FACTOR[AGE_VALUE_FACTOR.length - 1];
  if (effective <= first[0]) return first[1];
  if (effective >= last[0]) return last[1];
  for (let index = 1; index < AGE_VALUE_FACTOR.length; index++) {
    const [age1, factor1] = AGE_VALUE_FACTOR[index];
    if (effective > age1) continue;
    const [age0, factor0] = AGE_VALUE_FACTOR[index - 1];
    return factor0 + ((factor1 - factor0) * (effective - age0)) / (age1 - age0);
  }
  return last[1];
}

/** €1M reads 60; every doubling of value adds 4.4 (so €10M ≈ 75, €50M ≈ 85, €100M ≈ 89, €200M ≈ 94). */
function valueRating(effectiveValueEur: number): number {
  return 60 + 4.4 * Math.log2(Math.max(effectiveValueEur, 250_000) / 1_000_000);
}

/** Linear between anchor points, flat outside them. */
function scale(value: number, points: readonly (readonly [number, number])[]): number {
  if (value <= points[0][0]) return points[0][1];
  for (let index = 1; index < points.length; index++) {
    const [x1, y1] = points[index];
    if (value > x1) continue;
    const [x0, y0] = points[index - 1];
    return y0 + ((y1 - y0) * (value - x0)) / (x1 - x0);
  }
  return points[points.length - 1][1];
}

function outputBonus(position: PositionGroup, season: NonNullable<Auction2RatingInput['season']>): number {
  if (season.minutes < 450 || season.apps <= 0) return 0;
  // A short season says less: full weight only from about half a league season.
  const weight = Math.min(1, season.minutes / 1500);
  const per90 = (count: number) => (count * 90) / season.minutes;
  const assists = season.assists ?? 0;
  let bonus = 0;
  if (position === 'FWD') {
    bonus = scale(per90(season.goals + assists * 0.5), [[0.15, -2], [0.35, 0], [0.6, 1.5], [0.9, 3]]);
  } else if (position === 'MID') {
    bonus = scale(per90(season.goals + assists * 0.8), [[0.05, -1], [0.15, 0], [0.35, 1.5], [0.6, 3]]);
  } else if (position === 'DEF') {
    bonus = scale(per90(season.goals + assists * 0.8), [[0.05, 0], [0.2, 1], [0.35, 2]]);
  } else if (season.cleanSheets !== null) {
    bonus = scale(season.cleanSheets / season.apps, [[0.15, -1.5], [0.28, 0], [0.4, 1], [0.5, 2]]);
  }
  return bonus * weight;
}

function minutesBonus(season: NonNullable<Auction2RatingInput['season']>): number {
  return scale(season.minutes, [[600, -1.5], [1500, 0], [2700, 1]]);
}

export function rateAuctionPlayer(input: Auction2RatingInput): Auction2RatingWhy | null {
  const value = input.valueEur;
  if (value === null || !Number.isFinite(value) || value <= 0) return null;

  const positionFactor = POSITION_VALUE_FACTOR[input.position];
  const peak = input.peakValueEur && input.peakValueEur > value ? input.peakValueEur : value;
  // The age correction can lift an old player back toward what he was worth
  // at his best, never above it.
  const effective = Math.min(value * ageFactor(input.age, input.position), peak) * positionFactor;

  const fromValue = valueRating(effective);
  const output = input.season ? outputBonus(input.position, input.season) : 0;
  const minutes = input.season ? minutesBonus(input.season) : 0;
  const total = Math.max(
    AUCTION2_RATING_MIN,
    Math.min(AUCTION2_RATING_MAX, Math.round(fromValue + output + minutes))
  );
  return {
    value: Math.round(fromValue * 10) / 10,
    output: Math.round(output * 10) / 10,
    minutes: Math.round(minutes * 10) / 10,
    total,
  };
}

/** Whole years between a birth date and a reference date; null when either is unusable. */
export function ageOn(dateOfBirth: string | Date | null | undefined, on: Date): number | null {
  if (!dateOfBirth) return null;
  const born = dateOfBirth instanceof Date ? dateOfBirth : new Date(dateOfBirth);
  if (Number.isNaN(born.getTime())) return null;
  let age = on.getUTCFullYear() - born.getUTCFullYear();
  const beforeBirthday = on.getUTCMonth() < born.getUTCMonth()
    || (on.getUTCMonth() === born.getUTCMonth() && on.getUTCDate() < born.getUTCDate());
  if (beforeBirthday) age--;
  return age >= 0 && age < 80 ? age : null;
}
