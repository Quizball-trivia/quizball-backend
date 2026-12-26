const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** How long after its time a reminder may still go out. */
export const REMINDER_WINDOW_MS = 2 * HOUR;
/** The streak reminder leaves this much time to play before the day ends. */
const STREAK_LEAD_MS = 5 * HOUR;
/** Waking hours for the streak reminder, and the evening hour used when its time falls outside them. */
const FIRST_HOUR = 9, LAST_HOUR = 21, EVENING_HOUR = 20;

/** No reminder goes out in these local hours. */
export const NIGHT_FROM = 22, NIGHT_TO = 8;
export const awake = (hour: number | null) => hour !== null && hour >= NIGHT_TO && hour < NIGHT_FROM;

const formatters = new Map<string, Intl.DateTimeFormat>();
/** The hour (0–23) on a clock in `timeZone`; null for a zone this server does not know. */
export function localHour(at: Date, timeZone: string): number | null {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    try { formatter = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' }); } catch { return null; }
    formatters.set(timeZone, formatter);
  }
  return Number(formatter.format(at));
}

/**
 * When to remind a player in `timeZone` about the streak day ending at `dayEnd`: five hours before it, or at 20:00
 * the evening before when that would be in the night. The day ends at one moment for everyone (Buenos Aires midnight),
 * which is a morning in much of the world.
 */
export function streakReminderAt(dayEnd: Date, timeZone: string): Date | null {
  const lead = new Date(dayEnd.getTime() - STREAK_LEAD_MS);
  const hour = localHour(lead, timeZone);
  if (hour === null) return null;
  if (hour >= FIRST_HOUR && hour < LAST_HOUR) return lead;
  // Quarter-hour steps: every zone's offset is a multiple of one.
  const step = 15 * MINUTE;
  let at = lead.getTime();
  for (let i = 0; i < 100 && localHour(new Date(at), timeZone) !== EVENING_HOUR; i += 1) at -= step;
  while (localHour(new Date(at - step), timeZone) === EVENING_HOUR) at -= step;
  return new Date(at);
}

/** Whether the streak reminder of the day ending at `dayEnd` is still to come, open now, or over, in `timeZone`. */
export function streakWindow(now: Date, dayEnd: Date, timeZone: string): 'ahead' | 'open' | 'over' {
  const at = streakReminderAt(dayEnd, timeZone);
  if (!at) return 'over';
  if (now < at) return 'ahead';
  return now.getTime() < at.getTime() + REMINDER_WINDOW_MS ? 'open' : 'over';
}
