/**
 * Season 3 daily rewards: the numbers and the pure day rules. Everything here is deterministic; the service applies it
 * under the account's lock.
 *
 * Economy v3 (owner 2026-12-21): the daily Sky Shot is the main earner and pays by streak length; the three main ranked
 * modes come second (see rank.games.ts and rank.payout.ts); every other game's first finish of the day pays a token
 * amount. This replaced the Matchday calendar pay (100 to 550 a step), the one-off streak milestones (100 / 550 / 600,
 * then 1,500 every 30 days) and first-finish pay of 75 to 150.
 */

/**
 * What completing the day's Sky Shot pays, by the streak length that day reaches. Losing a 30-day streak costs about
 * 7,100 coins over the following month, which is the reason to keep it.
 */
export const STREAK_DAY_COINS: ReadonlyArray<{ from: number; coins: number }> = [
  { from: 1, coins: 300 },
  { from: 3, coins: 400 },
  { from: 7, coins: 500 },
  { from: 14, coins: 650 },
  { from: 30, coins: 800 },
  { from: 60, coins: 1_000 },
];

/** What the streak day that makes the streak `days` long pays. */
export function streakDayCoins(days: number): number {
  let coins: number = STREAK_DAY_COINS[0]!.coins;
  for (const tier of STREAK_DAY_COINS) if (days >= tier.from) coins = tier.coins;
  return coins;
}

/** The first streak length above `days` that pays more (null at the top). */
export function nextStreakTier(days: number): { days: number; coins: number } | null {
  const next = STREAK_DAY_COINS.find((tier) => tier.from > days);
  return next ? { days: next.from, coins: next.coins } : null;
}

/**
 * Matchday calendar: the n-th Matchday's place in a 7-step cycle. A missed day pauses it; nothing resets it. It no
 * longer pays (the Sky Shot streak does); the steps stay because Matchdays still drive season XP, badges and stickers.
 */
export const CALENDAR_COINS = [0, 0, 0, 0, 0, 0, 0] as const;
/** The last step of a calendar cycle. */
export const CALENDAR_LAST_STEP = CALENDAR_COINS.length;

/**
 * First finish of a game per UTC day: a token amount, for at most 4 games a day. A ranked result earns through the
 * ranked allowance instead and the daily Sky Shot through its streak, so neither is paid here.
 */
export const FIRST_FINISH_COINS = 25;
export const GAMES_PER_DAY = 4;
/** Kept for the API's shape (older clients read it): dailies share the one cap now. */
export const DAILIES_PER_DAY = GAMES_PER_DAY;
/**
 * Main ranked modes whose queue matches reach the rewards as a plain finish rather than a rank receipt (Auction, and
 * Tic Tac Toe outside a rated season): each pays the flat ranked amount through the day's ranked allowance.
 */
export const RANKED_FINISH_GAMES: ReadonlySet<string> = new Set(['auction', 'tic_tac_toe']);
/** Games paid elsewhere, so never by a first finish: the streak game and the main ranked modes. */
export const NO_FIRST_FINISH_GAMES: ReadonlySet<string> = new Set(['sky_shot', ...RANKED_FINISH_GAMES]);

/**
 * Streak milestones (once a season) and every 30 days in a row: they pay no coins any more (the daily amount grows
 * instead). Their receipts are still written, at 0 coins, because the Season Road reads them for milestone XP.
 */
export const STREAK_MILESTONES: ReadonlyArray<{ days: number; coins: number }> = [
  { days: 3, coins: 0 },
  { days: 7, coins: 0 },
  { days: 14, coins: 0 },
];
export const STREAK_EVERY = 30;
export const STREAK_EVERY_COINS = 0;

/** A finish counts only if it was really played: at least this long from the server-issued start. */
export const MIN_PLAY_MS = 30_000;
/** A player's own zone can change once in this many days (the first detection from the browser is always taken). */
export const ZONE_CHANGE_DAYS = 30;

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
export function calendarStep(number: number): { step: number; coins: number } {
  const step = ((Math.max(1, number) - 1) % CALENDAR_COINS.length) + 1;
  return { step, coins: CALENDAR_COINS[step - 1] };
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
 * Streak milestone receipts due for a run (0 coins now; read for season XP): early milestones it reaches (paid once per season; the key guards that), and the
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

/** What one first finish pays before the day's cap (nothing for a ranked result or a game paid elsewhere). */
export function firstFinishCoins(kind: FinishKind, game: string): { base: number; bonus: number } {
  if (kind === 'ranked' || NO_FIRST_FINISH_GAMES.has(game)) return { base: 0, bonus: 0 };
  return { base: FIRST_FINISH_COINS, bonus: 0 };
}

export type NextGoal =
  | { kind: 'placement'; left: number }
  /** Today's Sky Shot is not done: what completing it pays, and the streak length it makes. */
  | { kind: 'streak_today'; days: number; coins: number }
  /** Today is done: the next streak length that pays more, and how many more days it takes. */
  | { kind: 'streak_next'; days: number; coins: number; inDays: number }
  /** At the top of the ladder: tomorrow pays the same again. */
  | { kind: 'streak_keep'; days: number; coins: number };

/**
 * One next goal: placement left → today's Sky Shot → the next streak length that pays more.
 * `streak`: the streak now; `streakCountedToday`: today's Sky Shot is done.
 */
export function nextGoal(input: { placementLeft: number | null; streak: number; streakCountedToday: boolean }): NextGoal {
  if (input.placementLeft != null && input.placementLeft > 0) return { kind: 'placement', left: input.placementLeft };
  if (!input.streakCountedToday) return { kind: 'streak_today', days: input.streak + 1, coins: streakDayCoins(input.streak + 1) };
  const next = nextStreakTier(input.streak);
  if (next) return { kind: 'streak_next', days: next.days, coins: next.coins, inDays: next.days - input.streak };
  return { kind: 'streak_keep', days: input.streak + 1, coins: streakDayCoins(input.streak + 1) };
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
