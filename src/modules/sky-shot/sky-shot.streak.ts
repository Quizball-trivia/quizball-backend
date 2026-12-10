import { addDays } from '../daily/daily.calendar.js';

/** How far back a streak is read: longer streaks than this show as this many days. */
export const STREAK_WINDOW_DAYS = 400;

export interface Streak {
  /** Days in a row with a finished run, ending today or (not played yet today) yesterday. */
  current: number;
  /** The longest run of days within the window. */
  best: number;
  playedToday: boolean;
}

/** A member's streak from the days they finished (any order, YYYY-MM-DD), as of `today`. */
export function streakOf(finishedDays: readonly string[], today: string): Streak {
  const days = new Set(finishedDays.filter((day) => day <= today));
  const playedToday = days.has(today);
  let current = 0;
  for (let day = playedToday ? today : addDays(today, -1); days.has(day); day = addDays(day, -1)) current += 1;
  let best = 0;
  for (const day of days) {
    // Count each streak once, from its first day.
    if (days.has(addDays(day, -1))) continue;
    let length = 0;
    for (let d = day; days.has(d); d = addDays(d, 1)) length += 1;
    best = Math.max(best, length);
  }
  return { current, best, playedToday };
}
