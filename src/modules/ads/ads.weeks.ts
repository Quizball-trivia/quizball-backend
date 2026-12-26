/** Calendar helpers. Days are UTC YYYY-MM-DD strings; a week runs Monday to Sunday and is named by its Monday. */

export const UPCOMING_WEEKS = 8;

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

/** Monday of the week containing `day`. */
export function weekStartOf(day: string): string {
  const dow = new Date(`${day}T00:00:00Z`).getUTCDay();
  return addDays(day, -((dow + 6) % 7));
}

/** The next eight weeks: the Mondays after today (what the staff inventory table shows). */
export function upcomingWeeks(today: string): string[] {
  const first = addDays(weekStartOf(today), 7);
  return Array.from({ length: UPCOMING_WEEKS }, (_, i) => addDays(first, i * 7));
}

/** Days two inclusive date ranges have in common. */
export function overlapDays(aStart: string, aEnd: string, bStart: string, bEnd: string): number {
  const start = aStart > bStart ? aStart : bStart;
  const end = aEnd < bEnd ? aEnd : bEnd;
  return Math.max(0, daysBetween(start, end) + 1);
}

/** The first instant after the last day of a flight. */
export function endOfDay(day: string): number {
  return Date.parse(`${day}T00:00:00Z`) + DAY_MS;
}
