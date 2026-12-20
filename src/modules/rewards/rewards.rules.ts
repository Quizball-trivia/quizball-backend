/**
 * Season 3 Matchday and daily rewards: the approved numbers (ECONOMY-V2-PRICES §3, owner 2026-11-29) and the pure day
 * rules. Everything here is deterministic; the service applies it under the account's lock.
 */

/**
 * Matchday calendar: what the n-th Matchday of a 7-step cycle pays. A missed day pauses it; nothing resets it.
 * Helplines are no longer a reward (owner 12-20): step 7 pays its old 300 plus a 50/50's store price (250) in coins.
 */
export const CALENDAR_COINS = [100, 100, 100, 100, 125, 150, 550] as const;
/** The last step of a calendar cycle. */
export const CALENDAR_LAST_STEP = CALENDAR_COINS.length;

/** First finish of each game per UTC day (75, +25 for a server-checked good result), at most 6 games a day. */
export const FIRST_FINISH = { base: 75, good: 25 } as const;
/** A daily challenge (counts toward the 6): 100, +50 when perfect and server-checked; at most 3 dailies a day. */
export const DAILY_FINISH = { base: 100, good: 50 } as const;
export const GAMES_PER_DAY = 6;
export const DAILIES_PER_DAY = 3;

/**
 * Streak milestones, each paid once per season; then 1,500 for every 30 consecutive Matchdays. The 7-day milestone's
 * helpline became coins (owner 12-20): 300 + 250. `helplines` stays in the shape for older clients and is always 0.
 */
export const STREAK_MILESTONES: ReadonlyArray<{ days: number; coins: number; helplines: number }> = [
  { days: 3, coins: 100, helplines: 0 },
  { days: 7, coins: 550, helplines: 0 },
  { days: 14, coins: 600, helplines: 0 },
];
export const STREAK_EVERY = 30;
export const STREAK_EVERY_COINS = 1_500;

/** A finish counts only if it was really played: at least this long from the server-issued start. */
export const MIN_PLAY_MS = 30_000;
/** A player's own zone can change once in this many days (the first detection from the browser is always taken). */
export const ZONE_CHANGE_DAYS = 30;
/** The helpline older calendar/streak receipts owed (Quiz Match only); new rewards grant none. */
export const REWARD_HELPLINE = 'fifty' as const;

export type FinishKind = 'game' | 'daily' | 'ranked';

const DAY_MS = 86_400_000;
const dayFormatters = new Map<string, Intl.DateTimeFormat>();

export function isValidTimeZone(zone: unknown): zone is string {
  if (typeof zone !== 'string' || zone.length === 0 || zone.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** The calendar date (YYYY-MM-DD) of `at` in `zone`. */
export function localDay(at: Date, zone: string): string {
  let formatter = dayFormatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
    dayFormatters.set(zone, formatter);
  }
  return formatter.format(at);
}

export const utcDay = (at: Date): string => at.toISOString().slice(0, 10);

export function addDays(day: string, amount: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + amount * DAY_MS).toISOString().slice(0, 10);
}

export const daysBetween = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

const partFormatters = new Map<string, Intl.DateTimeFormat>();
/** The zone's offset from UTC at `at`, in ms (wall clock − UTC). */
function offsetMs(at: Date, zone: string): number {
  let formatter = partFormatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    partFormatters.set(zone, formatter);
  }
  const p = Object.fromEntries(formatter.formatToParts(at).map((x) => [x.type, x.value]));
  const wall = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return wall - Math.floor(at.getTime() / 1000) * 1000;
}

/** The first instant after `at` that is a new calendar day in `zone` (DST-safe). */
export function nextMidnight(at: Date, zone: string): Date {
  const next = addDays(localDay(at, zone), 1);
  const wallMidnight = Date.parse(`${next}T00:00:00Z`);
  let guess = wallMidnight - offsetMs(at, zone);
  guess = wallMidnight - offsetMs(new Date(guess), zone);
  // Never at or before `at`, and on the new day (a skipped midnight lands on the first instant that is the new day).
  while (guess <= at.getTime() || localDay(new Date(guess), zone) < next) guess += 15 * 60_000;
  return new Date(guess);
}

/** The account's Matchday window that started at or before a finish. */
export interface MatchdayWindow {
  localDay: string;
  timeZone: string;
  endsAt: Date;
}

/**
 * The Matchday a finish at `at` (in `zone`, the zone in force at `at`) belongs to. Matchdays are windows that never
 * overlap: a finish inside the previous window is that day; after it ends, a new day opens only once the player's own
 * date has moved past the previous label too (a hop west waits for the new zone's midnight). The new window ends at
 * the next local midnight, so a hop east can't open two days in one sitting; and the label counts the real days missed.
 */
export function matchdayFor(at: Date, zone: string, previous: MatchdayWindow | null): { day: string; counted: boolean; endsAt: Date } {
  if (previous && at < previous.endsAt) return { day: previous.localDay, counted: true, endsAt: previous.endsAt };
  const candidate = localDay(at, zone);
  if (previous && candidate <= previous.localDay) return { day: previous.localDay, counted: true, endsAt: previous.endsAt };
  let day = candidate;
  if (previous) {
    // Labels are a sequence: the next Matchday is the previous label + 1 + the real days missed in between, counted
    // from the previous window's last instant to this finish (the fewer of the old and the new zone's count). So a
    // zone change never skips or adds a day, and a freeze covers exactly the days really missed.
    const last = new Date(previous.endsAt.getTime() - 1);
    const missed = Math.max(0, Math.min(
      daysBetween(localDay(last, zone), localDay(at, zone)),
      daysBetween(localDay(last, previous.timeZone), localDay(at, previous.timeZone)),
    ) - 1);
    day = addDays(previous.localDay, 1 + missed);
  }
  return { day, counted: false, endsAt: nextMidnight(at, zone) };
}

/** The calendar step (1..7) of the account's n-th Matchday, and what it pays. */
export function calendarStep(number: number): { step: number; coins: number; helplines: number } {
  const step = ((Math.max(1, number) - 1) % CALENDAR_COINS.length) + 1;
  return { step, coins: CALENDAR_COINS[step - 1], helplines: 0 };
}

/**
 * The run of consecutive days that contains `day`, from the account's Matchdays (any order). Null when `day` is not
 * one of them.
 */
export function runContaining(days: readonly string[], day: string): { start: string; end: string; length: number } | null {
  const set = new Set(days);
  if (!set.has(day)) return null;
  let start = day;
  while (set.has(addDays(start, -1))) start = addDays(start, -1);
  let end = day;
  while (set.has(addDays(end, 1))) end = addDays(end, 1);
  return { start, end, length: daysBetween(start, end) + 1 };
}

/** The streak a player holds on `today`: the run ending today, or yesterday (today is still open), else 0. */
export function currentStreak(days: readonly string[], today: string): { length: number; countedToday: boolean } {
  const set = new Set(days);
  const end = set.has(today) ? today : set.has(addDays(today, -1)) ? addDays(today, -1) : null;
  if (!end) return { length: 0, countedToday: false };
  return { length: runContaining(days, end)!.length, countedToday: end === today };
}

/**
 * Streak rewards due for a run: early milestones it reaches (paid once per season; the key guards that), and the
 * every-30 awards it has earned beyond those already paid inside it (`paidEvery`), each keyed by the day it was reached.
 * A late day that joins two runs therefore never pays a multiple of 30 twice.
 */
export function streakRewardsFor(run: { start: string; length: number }, paidEvery: number): {
  milestones: typeof STREAK_MILESTONES;
  every: Array<{ reachedOn: string; days: number }>;
} {
  const milestones = STREAK_MILESTONES.filter((m) => run.length >= m.days);
  const every: Array<{ reachedOn: string; days: number }> = [];
  for (let k = paidEvery + 1; k * STREAK_EVERY <= run.length; k += 1) {
    every.push({ reachedOn: addDays(run.start, k * STREAK_EVERY - 1), days: k * STREAK_EVERY });
  }
  return { milestones, every };
}

/** What one first finish pays before the day's caps. */
export function firstFinishCoins(kind: FinishKind, good: boolean): { base: number; bonus: number } {
  const table = kind === 'daily' ? DAILY_FINISH : FIRST_FINISH;
  return { base: table.base, bonus: good ? table.good : 0 };
}

export type NextGoal =
  | { kind: 'placement'; left: number }
  | { kind: 'matchday_today'; number: number; coins: number }
  | { kind: 'calendar'; number: number; step: number; coins: number; helplines: number }
  | { kind: 'streak'; days: number; coins: number; helplines: number; inDays: number };

/**
 * One next goal, in the approved order (PROGRESSION §2.3): placement left → (tier, owned by rank) → the next Matchday
 * or streak milestone. A milestone wins over the calendar only when tomorrow reaches it.
 */
export function nextGoal(input: {
  placementLeft: number | null;
  matchdays: number;
  countedToday: boolean;
  streak: number;
  /** Today's streak day is won (the next streak length is reached tomorrow, else today). */
  streakCountedToday?: boolean;
  paidMilestones: ReadonlySet<number>;
}): NextGoal {
  if (input.placementLeft != null && input.placementLeft > 0) return { kind: 'placement', left: input.placementLeft };
  if (!input.countedToday) {
    const today = calendarStep(input.matchdays + 1);
    return { kind: 'matchday_today', number: input.matchdays + 1, coins: today.coins };
  }
  const reach = input.streak + 1;
  const inDays = input.streakCountedToday === false ? 0 : 1;
  const milestone = STREAK_MILESTONES.find((m) => m.days === reach && !input.paidMilestones.has(m.days));
  if (milestone) return { kind: 'streak', days: milestone.days, coins: milestone.coins, helplines: milestone.helplines, inDays };
  if (reach % STREAK_EVERY === 0) return { kind: 'streak', days: reach, coins: STREAK_EVERY_COINS, helplines: 0, inDays };
  const next = calendarStep(input.matchdays + 1);
  return { kind: 'calendar', number: input.matchdays + 1, step: next.step, coins: next.coins, helplines: next.helplines };
}

/** The Matchday streak's freezes before the online streak (STREAKS.md): no longer written; kept for its tests. */
export const FREEZES_PER_WEEK = 1;
export const FREEZES_MAX = 2;

/** The Monday of a local date's week. */
export function weekOf(day: string): string {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return addDays(day, -((weekday + 6) % 7));
}

/** Freezes held on `day` after the weekly grants since `lastWeek` (the first week grants one). */
export function freezesAfterGrants(held: number, lastWeek: string | null, day: string): { freezes: number; week: string } {
  const week = weekOf(day);
  if (!lastWeek) return { freezes: Math.min(FREEZES_MAX, held + FREEZES_PER_WEEK), week };
  const weeks = Math.max(0, Math.round(daysBetween(lastWeek, week) / 7));
  return { freezes: Math.min(FREEZES_MAX, held + weeks * FREEZES_PER_WEEK), week: weeks > 0 ? week : lastWeek };
}
