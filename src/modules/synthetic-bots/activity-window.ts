/**
 * Shared activity-window predicate for roster bots.
 *
 * Extracted from `synthetic-bot-selection.service.ts` so the social workers
 * (rename, and any future bot-visible action) apply EXACTLY the same window as
 * match selection. Two copies of the past-midnight wrap logic would eventually
 * disagree, and a bot renaming at 04:00 while never playing then is precisely
 * the kind of inconsistency that reads as automation.
 */

/** The per-bot schedule shape stored in `synthetic_player_profiles.schedule`. */
interface ScheduleShape {
  startHour?: unknown;
  endHour?: unknown;
  tz?: unknown;
}

const DEFAULT_TZ = 'Asia/Tbilisi';
const validZones = new Map<string, boolean>();

/**
 * The zone a bot's hours are written in. The original roster predates the field and is Tbilisi; localized bots carry
 * their home city's zone. An unknown zone falls back to Tbilisi rather than throwing in a matchmaking path.
 */
export function scheduleTimeZone(schedule: unknown): string {
  const tz = (schedule as ScheduleShape | null)?.tz;
  if (typeof tz !== 'string' || tz === '') return DEFAULT_TZ;
  let ok = validZones.get(tz);
  if (ok === undefined) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      ok = true;
    } catch {
      ok = false;
    }
    validZones.set(tz, ok);
  }
  return ok ? tz : DEFAULT_TZ;
}

const hourFormatters = new Map<string, Intl.DateTimeFormat>();
const hourCache = new Map<string, number>();
const HOUR_CACHE_MAX = 512;

/**
 * Local hour of `now` in `tz`. Selection asks this for ~2,700 bots per pairing with one `now` and a few dozen zones;
 * formatting each time cost ~120 ms, so hours are cached per zone and UTC minute (zones shift on minute boundaries).
 */
function localHour(tz: string, now: Date): number {
  const key = `${tz}|${Math.floor(now.getTime() / 60_000)}`;
  const hit = hourCache.get(key);
  if (hit !== undefined) return hit;
  let f = hourFormatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: '2-digit', hour12: false });
    hourFormatters.set(tz, f);
  }
  const hour = Number.parseInt(f.format(now), 10) % 24;
  if (hourCache.size >= HOUR_CACHE_MAX) hourCache.clear();
  hourCache.set(key, hour);
  return hour;
}

/**
 * Is `now` inside the bot's active-hour window (in the bot's own zone, Asia/Tbilisi by default)?
 *
 * A missing or malformed schedule returns true: the schedule is the LAST soft
 * constraint relaxed during selection, so a bad one must never hard-exclude.
 */
export function isWithinScheduleWindow(schedule: unknown, now = new Date()): boolean {
  const parsed = schedule as ScheduleShape | null;
  const start = typeof parsed?.startHour === 'number' ? parsed.startHour : null;
  const endRaw = typeof parsed?.endHour === 'number' ? parsed.endHour : null;
  if (start === null || endRaw === null) return true;

  const hour = localHour(scheduleTimeZone(parsed), now);

  // Generated evening schedules encode past-midnight windows as endHour > 24
  // (e.g. 17→25 means 17:00–00:59). Treat any endHour ≥ 24 as wrapping, and
  // normalize to [0,24) for the comparison so 00:00–00:59 is correctly INCLUDED.
  const end = ((endRaw % 24) + 24) % 24;
  const startNorm = ((start % 24) + 24) % 24;
  if (startNorm === end) return true;
  return startNorm < end ? hour >= startNorm && hour < end : hour >= startNorm || hour < end;
}
