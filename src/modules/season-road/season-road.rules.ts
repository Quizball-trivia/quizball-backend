/**
 * Season XP amounts (docs/season3/PROGRESSION-SYSTEM.md §3.2–3.3), pure. Per account and Matchday day (the player's
 * local day, as reward_matchdays): the n-th counted finish of the day earns 20 / 10 / 5 (never 0), a short game half
 * of that; a good result +10 within the first 10; the first finish of a game that day +20 (6 games); the finish that
 * opens the Matchday +50; Debut +100; streak milestones once a season. Ranked: the same pair a 3rd time in 24 h earns half
 * match XP (the receipt's repeat factor), placement completed +200, each new peak tier 150 + 50 per tier (600 at the top).
 */
import type { LengthClass } from './game-manifest.js';

export const FINISH_BANDS: ReadonlyArray<{ through: number; xp: number }> = [
  { through: 10, xp: 20 },
  { through: 30, xp: 10 },
  { through: Number.POSITIVE_INFINITY, xp: 5 },
];
export const GOOD_RESULT_XP = 10;
export const GOOD_RESULT_FINISHES = 10;
export const FIRST_GAME_XP = 20;
export const FIRST_GAMES_PER_DAY = 6;
export const MATCHDAY_XP = 50;
export const DEBUT_XP = 100;
export const STREAK_XP: Readonly<Record<number, number>> = { 3: 100, 7: 250, 14: 500 };
export const STREAK_EVERY = { days: 30, xp: 1_000 } as const;
export const PLACEMENT_XP = 200;
/** Tier numbers are 1-based (1 = the bottom tier, which pays nothing). */
export const TOP_TIER = 11;

export interface FinishXpInput {
  /** 1-based: this finish's place among the account's counted finishes of its Matchday day. */
  n: number;
  length: LengthClass;
  good: boolean;
  /** No earlier counted finish of this canonical game that day. */
  firstOfGame: boolean;
  /** Distinct games with a counted finish that day before this one. */
  gamesBefore: number;
  matchdayOpened: boolean;
  debut: boolean;
  /** A ranked repeat-pair result (receipt repeat factor below 1): half the match XP (finish + good result). */
  repeat?: boolean;
}

export interface FinishXp {
  finish: number;
  good: number;
  firstGame: number;
  matchday: number;
  debut: number;
  total: number;
}

export function bandXp(n: number): number {
  return FINISH_BANDS.find((b) => n <= b.through)!.xp;
}

export function finishXp(input: FinishXpInput): FinishXp {
  const base = bandXp(Math.max(1, input.n));
  const full = input.length === 'short' ? Math.ceil(base / 2) : base;
  const fullGood = input.good && input.n <= GOOD_RESULT_FINISHES ? GOOD_RESULT_XP : 0;
  const finish = input.repeat ? Math.ceil(full / 2) : full;
  const good = input.repeat ? Math.ceil(fullGood / 2) : fullGood;
  const firstGame = input.firstOfGame && input.gamesBefore < FIRST_GAMES_PER_DAY ? FIRST_GAME_XP : 0;
  const matchday = input.matchdayOpened ? MATCHDAY_XP : 0;
  const debut = input.debut ? DEBUT_XP : 0;
  return { finish, good, firstGame, matchday, debut, total: finish + good + firstGame + matchday + debut };
}

/** XP for reaching a streak length (0 when it is no milestone). Each length pays once a season (the ledger key). */
export function streakXp(days: number): number {
  if (STREAK_XP[days]) return STREAK_XP[days]!;
  return days > 0 && days % STREAK_EVERY.days === 0 ? STREAK_EVERY.xp : 0;
}

/** XP for reaching this tier (1-based) for the first time in a game and season. */
export function peakTierXp(tier: number): number {
  if (tier < 2 || tier > TOP_TIER) return 0;
  return tier === TOP_TIER ? 600 : 150 + 50 * (tier - 2);
}

/** The running count of one Matchday day, in the order its finishes were recorded. */
export interface DayState { n: number; games: Set<string> }
export const emptyDay = (): DayState => ({ n: 0, games: new Set() });
