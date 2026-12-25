/** Calendar rules for bookings. Days are UTC YYYY-MM-DD strings; a week runs Monday to Sunday and is named by its Monday. */

export const BOOKABLE_WEEKS = 8;
/** A week can be booked until this many days before its Monday (time to review the order and the creative). */
export const LEAD_DAYS = 3;

const DAY_MS = 86_400_000;

export function adsToday(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

export function isDay(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`))
    && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}

export function isMonday(day: string): boolean {
  return isDay(day) && new Date(`${day}T00:00:00Z`).getUTCDay() === 1;
}

/** Monday of the week containing `day`. */
export function weekStartOf(day: string): string {
  const dow = new Date(`${day}T00:00:00Z`).getUTCDay();
  return addDays(day, -((dow + 6) % 7));
}

/** The next eight weeks: the Mondays after today. */
export function upcomingWeeks(today: string): string[] {
  const first = addDays(weekStartOf(today), 7);
  return Array.from({ length: BOOKABLE_WEEKS }, (_, i) => addDays(first, i * 7));
}

/** Whether a week is still open for orders today, capacity aside. */
export function weekOpen(weekStart: string, today: string): boolean {
  return upcomingWeeks(today).includes(weekStart) && daysBetween(today, weekStart) >= LEAD_DAYS;
}

export interface Need { placementId: string; market: string; units: number }

/** Key of one sellable cell: a placement in a market in a week. */
export function slotKey(placementId: string, market: string, weekStart: string): string {
  return `${placementId}:${market}:${weekStart}`;
}

export interface WeekAvailability {
  weekStart: string;
  bookable: boolean;
  reason?: 'TOO_SOON' | 'SOLD_OUT';
  /** Fewest free board slots across the chosen markets, when boards are part of the order or no line is chosen yet. */
  boardSlotsOpen?: number;
}

/**
 * The calendar for an order. `sold` maps slotKey → units already held; `capacity` maps placement → units on sale.
 * A week is bookable when it is open and every line × market still has room.
 */
export function availability(input: {
  today: string;
  needs: Need[];
  markets: string[];
  sold: Map<string, number>;
  capacity: Map<string, number>;
  boardPlacementId?: string;
}): WeekAvailability[] {
  const { today, needs, markets, sold, capacity, boardPlacementId = 'boards' } = input;
  const boardCapacity = capacity.get(boardPlacementId);
  return upcomingWeeks(today).map((weekStart) => {
    const out: WeekAvailability = { weekStart, bookable: true };
    if (boardCapacity !== undefined && markets.length > 0) {
      out.boardSlotsOpen = Math.max(0, Math.min(...markets.map((m) => boardCapacity - (sold.get(slotKey(boardPlacementId, m, weekStart)) ?? 0))));
    }
    if (daysBetween(today, weekStart) < LEAD_DAYS) {
      out.bookable = false;
      out.reason = 'TOO_SOON';
      return out;
    }
    const full = needs.some((n) => (capacity.get(n.placementId) ?? 0) - (sold.get(slotKey(n.placementId, n.market, weekStart)) ?? 0) < n.units);
    if (full) {
      out.bookable = false;
      out.reason = 'SOLD_OUT';
    }
    return out;
  });
}

const WEEK_SECONDS = 7 * 86_400;

/** Seconds of the interval [from, to) that fall inside the booked weeks. */
export function secondsInsideWeeks(weeks: string[], from: Date, to: Date): number {
  let total = 0;
  for (const week of new Set(weeks)) {
    const start = Date.parse(`${week}T00:00:00Z`);
    const overlap = Math.min(to.getTime(), start + WEEK_SECONDS * 1000) - Math.max(from.getTime(), start);
    if (overlap > 0) total += overlap / 1000;
  }
  return Math.floor(total);
}

/** The part of a campaign's booked time it was not paused: 1 when never paused, 0 when paused throughout. */
export function activeShare(weeks: string[], pausedSeconds: number): number {
  const booked = new Set(weeks).size * WEEK_SECONDS;
  if (booked <= 0) return 0;
  return Math.min(1, Math.max(0, 1 - pausedSeconds / booked));
}
