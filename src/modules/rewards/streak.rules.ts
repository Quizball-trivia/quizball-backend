/**
 * Season 3 daily streak (docs/season3/STREAKS.md): the numbers (owner placeholders) and the pure day rules. The
 * service applies them under the account's lock.
 */
import { addDays, daysBetween } from './rewards.rules.js';

export type StreakRule = 'win' | 'play' | 'sky_shot';

export const STREAK_STARTER_FREEZES = 3;
export const STREAK_FREEZE_CAP = 3;
export const STREAK_FREEZE_COINS = 500;
/** In-season streak lengths that add one freeze (once a season each, granted even at the cap). */
export const STREAK_FREEZE_MILESTONES: readonly number[] = [7, 30, 100, 365];
/**
 * What repairing a lost streak costs, by the length that was lost: a longer streak pays more a day, so losing it costs
 * more and bringing it back is priced to match (a 30-day streak is worth about 7,100 coins over the next month).
 */
export const STREAK_REPAIR_PRICES: ReadonlyArray<{ from: number; coins: number }> = [
  { from: 1, coins: 1_000 },
  { from: 14, coins: 2_500 },
  { from: 30, coins: 4_000 },
];
export function repairCoins(lostLength: number): number {
  let coins: number = STREAK_REPAIR_PRICES[0]!.coins;
  for (const tier of STREAK_REPAIR_PRICES) if (lostLength >= tier.from) coins = tier.coins;
  return coins;
}
/** A lost streak can be repaired until the end of this many local days after the day it was lost. */
export const STREAK_REPAIR_DAYS = 2;
export const STREAK_REPAIR_MIN_DAYS = 3;

const CELEBRATE_EARLY: readonly number[] = [3, 7, 14, 30, 50, 100, 150, 200, 250, 300, 365];
/** Streak lengths with a milestone celebration: the early list, then every 100 after 365. */
export function isCelebration(days: number): boolean {
  return CELEBRATE_EARLY.includes(days) || (days > 365 && days % 100 === 0);
}
export function nextCelebration(days: number): number {
  const early = CELEBRATE_EARLY.find((d) => d > days);
  return early ?? (Math.floor(days / 100) + 1) * 100;
}

/** One online result as the game that produced it reports it. */
/** `win`: a rank receipt 'win' (no repeat-pair discount), a sole Auction 1st place, a Tic Tac Toe queue win. */
export type OnlineResult = { win: boolean };

/** Only the server's daily finish path can emit the sky_shot source. */
export function qualifies(rule: StreakRule, online: OnlineResult | undefined, source?: string): boolean {
  if (rule === 'sky_shot') return source === 'sky_shot';
  if (!online) return false;
  return rule === 'play' || online.win;
}

export type Settlement =
  | { kind: 'none' }
  | { kind: 'cover'; days: string[] }
  | { kind: 'lost'; lostDay: string };

/**
 * What the missed days since the run's last kept day ask for, on `today` (still open, never missed).
 * `lastDay`: the last streak day; `coveredThrough`: the last day a freeze or repair kept after it (or `lastDay`).
 * Covered when the freezes held cover every missed day; otherwise lost on the first day nothing could cover.
 */
export function settleGap(input: { lastDay: string; coveredThrough: string; today: string; held: number }): Settlement {
  const missed = daysBetween(input.coveredThrough, input.today) - 1;
  if (missed <= 0) return { kind: 'none' };
  if (missed <= input.held) {
    return { kind: 'cover', days: Array.from({ length: missed }, (_, i) => addDays(input.coveredThrough, i + 1)) };
  }
  return { kind: 'lost', lostDay: addDays(input.coveredThrough, input.held + 1) };
}

/** The last local day a lost streak can still be repaired on. */
export const repairUntilDay = (lostDay: string): string => addDays(lostDay, STREAK_REPAIR_DAYS);

export function canRepair(input: { lostDay: string; lostLength: number; today: string }): boolean {
  return input.lostLength >= STREAK_REPAIR_MIN_DAYS && input.today <= repairUntilDay(input.lostDay) && input.today > input.lostDay;
}

/** `pending`: yesterday, in the first minutes after midnight, while a late result may still land. */
export type WeekDayState = 'win' | 'freeze' | 'repair' | 'missed' | 'today' | 'pending' | 'future' | 'before';

/** Monday..Sunday of `today`'s week: what each day was for the streak. `startedOn`: the account's first streak touch. */
export function weekView(input: {
  today: string;
  countedToday: boolean;
  streakDays: ReadonlySet<string>;
  covers: ReadonlyMap<string, 'freeze' | 'repair'>;
  startedOn: string | null;
  pendingDay?: string | null;
}): Array<{ day: string; state: WeekDayState }> {
  const weekday = new Date(`${input.today}T00:00:00Z`).getUTCDay();
  const monday = addDays(input.today, -((weekday + 6) % 7));
  return Array.from({ length: 7 }, (_, i) => {
    const day = addDays(monday, i);
    let state: WeekDayState;
    if (day > input.today) state = 'future';
    else if (input.streakDays.has(day)) state = 'win';
    else if (day === input.today) state = input.countedToday ? 'win' : 'today';
    else if (input.covers.has(day)) state = input.covers.get(day)!;
    else if (day === input.pendingDay) state = 'pending';
    else if (input.startedOn && day < input.startedOn) state = 'before';
    else state = 'missed';
    return { day, state };
  });
}
