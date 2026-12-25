/**
 * What a member's streak asks to be told about now. Missed days are only settled in the database when the player comes
 * back, so for someone who stays away the same rule (settleGap) is applied here without writing anything.
 */
import { RELEASE_TIME_ZONE, releaseDay } from '../daily/daily.calendar.js';
import { addDays, nextMidnight } from '../rewards/rewards.rules.js';
import { STREAK_REPAIR_DAYS, STREAK_REPAIR_MIN_DAYS, repairUntilDay, settleGap } from '../rewards/streak.rules.js';

/** A result that ended just before midnight may still be settling (streak.service SETTLE_GRACE_MS). */
const GRACE_MS = 30 * 60_000;
const HOUR_MS = 3_600_000;
/** Shorter streaks are not worth a message (and could not be repaired either). */
export const MIN_STREAK = STREAK_REPAIR_MIN_DAYS;

export interface StreakStanding {
  /** The last day the streak grew. */
  lastDay: string;
  /** The days a freeze or repair kept after it. */
  covers: readonly string[];
  /** Recent days a freeze already kept, whether or not the player has played since. */
  frozen: readonly string[];
  freezes: number;
  /** The loss already settled, if any. */
  lostRunEnd: string | null;
  lostDay: string | null;
  timeZone: string;
}

/** `runDay`: the day the streak it is about reached, to measure its length. */
export type StreakMoment = { day: string; runDay: string } & (
  | { kind: 'at_risk'; hoursLeft: number }
  | { kind: 'freeze_used'; at: Date; freezesLeft: number }
  | { kind: 'lost'; at: Date; repairUntil: Date });

const dayEnd = (day: string): Date => nextMidnight(new Date(`${day}T12:00:00Z`), RELEASE_TIME_ZONE);

const hourFormatters = new Map<string, Intl.DateTimeFormat>();
function localHour(at: Date, zone: string): number {
  let formatter = hourFormatters.get(zone);
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', hour: '2-digit' });
    } catch {
      formatter = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', hourCycle: 'h23', hour: '2-digit' });
    }
    hourFormatters.set(zone, formatter);
  }
  return Number(formatter.format(at));
}

/**
 * The streak day ends at midnight in Buenos Aires for everyone: 07:00 in Tbilisi, 19:00 in Los Angeles. The warning
 * goes out in the player's own evening, or in the day's last hours where it ends before their evening; never at night.
 */
export function isWarningTime(now: Date, timeZone: string, hoursLeft: number): boolean {
  const hour = localHour(now, timeZone);
  if (hour < 10 || hour >= 22 || hoursLeft < 1) return false;
  return hoursLeft <= 5 || (hour >= 19 && hoursLeft <= 20);
}

export function streakMoments(s: StreakStanding, now: Date): StreakMoment[] {
  const today = releaseDay(now);
  // The day missed days are counted up to: still yesterday during the grace after midnight.
  const settled = releaseDay(new Date(now.getTime() - GRACE_MS));
  const lost = (day: string, runDay: string): StreakMoment[] => (day >= addDays(settled, -STREAK_REPAIR_DAYS)
    ? [{ kind: 'lost', day, runDay, at: dayEnd(day), repairUntil: dayEnd(repairUntilDay(day)) }] : []);

  // A settled loss is still news after the player has started again: it can be repaired.
  const moments = s.lostRunEnd && s.lostDay ? lost(s.lostDay, s.lostRunEnd) : [];
  if (s.lostRunEnd && s.lastDay <= s.lostRunEnd) return moments;

  const covers = new Set(s.covers);
  let coveredThrough = s.lastDay;
  while (covers.has(addDays(coveredThrough, 1))) coveredThrough = addDays(coveredThrough, 1);

  const gap = settleGap({ lastDay: s.lastDay, coveredThrough, today: settled, held: s.freezes });
  if (gap.kind === 'lost') return [...moments, ...lost(gap.lostDay, s.lastDay)];

  const spent = gap.kind === 'cover' ? gap.days : [];
  const freezesLeft = s.freezes - spent.length;
  const yesterday = addDays(settled, -1);
  if (spent.includes(yesterday) || s.frozen.includes(yesterday)) {
    moments.push({ kind: 'freeze_used', day: yesterday, runDay: spent.includes(yesterday) ? s.lastDay : yesterday, at: dayEnd(yesterday), freezesLeft });
  }
  // With a freeze in hand a missed day costs a freeze, not the streak.
  if (today === settled && s.lastDay < today && freezesLeft <= 0) {
    const hoursLeft = (dayEnd(today).getTime() - now.getTime()) / HOUR_MS;
    if (isWarningTime(now, s.timeZone, hoursLeft)) moments.push({ kind: 'at_risk', day: today, runDay: s.lastDay, hoursLeft: Math.floor(hoursLeft) });
  }
  return moments;
}
