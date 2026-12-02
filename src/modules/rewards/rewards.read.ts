import { sql } from '../../db/index.js';
import {
  CALENDAR_COINS, CALENDAR_HELPLINE_STEP, DAILIES_PER_DAY, GAMES_PER_DAY, STREAK_EVERY, STREAK_EVERY_COINS,
  STREAK_MILESTONES, ZONE_CHANGE_DAYS, FREEZES_MAX, calendarStep, daysBetween, freezesAfterGrants, isValidTimeZone, matchdayFor, nextGoal,
  utcDay, type NextGoal,
} from './rewards.rules.js';
import { ensureProfile, inSeasonLength, isRewardsEnabled, recordedFinish, rewardsReady, runAround, seasonKey, zoneAt, type FinishRewards } from './rewards.service.js';
import { catchUpRankedFinishes, placementLeftFor } from './rewards.ranked.js';

export interface RewardsState {
  enabled: true;
  timeZone: string;
  zoneSource: string;
  /** When the zone may change again (null: now). */
  zoneChangeFrom: string | null;
  today: {
    /** The player's Matchday label now, and whether it already counted. */
    day: string;
    counted: boolean;
    utcDay: string;
    gamesCounted: number;
    gamesCap: number;
    dailiesCounted: number;
    dailiesCap: number;
    coins: number;
  };
  calendar: {
    /** Matchdays so far (the account's calendar position). */
    matchdays: number;
    /** This cycle's 7 steps; `done` ones are paid, `today` is the step today's Matchday paid. */
    steps: Array<{ step: number; coins: number; helplines: number; done: boolean; today: boolean }>;
  };
  streak: {
    days: number;
    countedToday: boolean;
    /** Streak freezes held (1 free a week, at most `freezesMax`), used automatically on a missed day. */
    freezes: number;
    freezesMax: number;
    milestones: Array<{ days: number; coins: number; helplines: number; paid: boolean }>;
    every: { days: number; coins: number };
  };
  debut: { unlocked: boolean; at: string | null };
  finish: FinishRewards | null;
  nextGoal: NextGoal;
}

const PLACEMENT_SOURCE = /^rank:/;

/**
 * The caller's rewards today: Matchday, calendar, streak, today's caps and, when asked, what one finish counted for
 * (the reward sheet). Null when rewards are off (the web then shows nothing).
 */
export async function rewardsState(userId: string, finish?: { source: string; ref: string }, now = new Date()): Promise<RewardsState | null> {
  if (!isRewardsEnabled() || !(await rewardsReady())) return null;
  const [user] = await sql<Array<{ country: string | null; member: boolean }>>`
    SELECT country, NOT (is_guest OR is_ai OR partner_slug IS NOT NULL) AS member FROM users WHERE id = ${userId}`;
  if (!user?.member) return null;
  // A ranked result settled on a replica that went down before telling this module is counted now.
  await catchUpRankedFinishes(userId);

  const profile = await ensureProfile(sql, userId, user.country);
  const [latest] = await sql<Array<{ d: string; time_zone: string; ends_at: Date }>>`
    SELECT local_day::text AS d, time_zone, ends_at FROM reward_matchdays
    WHERE user_id = ${userId} AND first_finish_at <= ${now} ORDER BY first_finish_at DESC LIMIT 1`;
  const [count] = await sql<Array<{ n: number }>>`SELECT COALESCE(MAX(number), 0)::int AS n FROM reward_matchdays WHERE user_id = ${userId}`;
  const label = matchdayFor(now, zoneAt(profile, now), latest ? { localDay: latest.d, timeZone: latest.time_zone, endsAt: latest.ends_at } : null);
  const counted = label.counted;
  const today = label.day;
  const matchdays = count?.n ?? 0;
  // The streak: the run ending today (counted) or ending on the last Matchday when that was the day before today.
  const lastRun = latest ? await runAround(sql, userId, latest.d) : null;
  // Freezes held today (this week's free one included): a gap they cover keeps the streak alive until the next finish
  // uses them.
  const freezes = freezesAfterGrants(profile.freezes, profile.freeze_week, today).freezes;
  const missed = lastRun ? daysBetween(lastRun.end, today) - 1 : 0;
  const alive = lastRun && (counted ? lastRun.end === today : missed <= freezes);
  const streak = { length: alive ? lastRun.length : 0, countedToday: Boolean(alive && counted) };

  // The streak's Matchdays in this season: the once-per-season milestones (and so the next goal) count these.
  const seasonStreak = alive && lastRun ? (await inSeasonLength(sql, userId, lastRun, now, zoneAt(profile, now))).length : 0;

  const uDay = utcDay(now);
  const [caps] = await sql<Array<{ games: number; dailies: number; coins: number }>>`
    SELECT games, dailies, coins FROM reward_days WHERE user_id = ${userId} AND utc_day = ${uDay}`;
  const paid = await sql<Array<{ key: string; kind: string; created_at: Date }>>`
    SELECT key, kind, created_at FROM reward_receipts WHERE user_id = ${userId} AND kind IN ('streak', 'debut')`;
  const seasonId = await seasonKey(sql, now);
  const paidMilestones = new Set(paid.filter((p) => p.kind === 'streak' && p.key.startsWith(`streak:${userId}:${seasonId}:`)).map((p) => Number(p.key.split(':').pop())));
  const debut = paid.find((p) => p.kind === 'debut');

  // This cycle: after a counted 7th step the next Matchday starts a new cycle.
  const lastStep = matchdays > 0 ? calendarStep(matchdays).step : 0;
  const cycleDone = counted ? lastStep : lastStep === CALENDAR_HELPLINE_STEP ? 0 : lastStep;
  const steps = CALENDAR_COINS.map((coins, i) => ({
    step: i + 1, coins, helplines: i + 1 === CALENDAR_HELPLINE_STEP ? 1 : 0, done: i + 1 <= cycleDone, today: counted && i + 1 === lastStep,
  }));

  const finished = finish ? await recordedFinish(sql, { ...finish, userId }) : null;
  const placementLeft = finish && PLACEMENT_SOURCE.test(finish.source) ? await placementLeftFor(userId, finish.source, finish.ref) : null;
  const zoneChangeFrom = profile.zone_source === 'browser'
    ? new Date(profile.zone_set_at.getTime() + ZONE_CHANGE_DAYS * 86_400_000)
    : null;

  return {
    enabled: true,
    timeZone: profile.time_zone,
    zoneSource: profile.zone_source,
    zoneChangeFrom: zoneChangeFrom && zoneChangeFrom > now ? zoneChangeFrom.toISOString() : null,
    today: {
      day: today, counted, utcDay: uDay,
      gamesCounted: caps?.games ?? 0, gamesCap: GAMES_PER_DAY, dailiesCounted: caps?.dailies ?? 0, dailiesCap: DAILIES_PER_DAY, coins: caps?.coins ?? 0,
    },
    calendar: { matchdays, steps },
    streak: {
      days: streak.length, countedToday: streak.countedToday, freezes, freezesMax: FREEZES_MAX,
      milestones: STREAK_MILESTONES.map((m) => ({ days: m.days, coins: m.coins, helplines: m.helplines, paid: paidMilestones.has(m.days) })),
      every: { days: STREAK_EVERY, coins: STREAK_EVERY_COINS },
    },
    debut: { unlocked: Boolean(debut), at: debut ? debut.created_at.toISOString() : null },
    finish: finished,
    nextGoal: nextGoal({ placementLeft, matchdays, countedToday: counted, streak: streak.length, seasonStreak, paidMilestones }),
  };
}

/**
 * The player's zone, from their browser. The first one reported replaces the country/UTC default at once; after that
 * it can change once every 30 days. A change never opens a day sooner (see `matchdayFor`).
 */
export async function setTimeZone(userId: string, zone: string, now = new Date()): Promise<{ timeZone: string; changed: boolean; zoneChangeFrom: string | null } | null> {
  if (!isRewardsEnabled() || !(await rewardsReady())) return null;
  if (!isValidTimeZone(zone)) return null;
  return sql.begin(async (txn) => {
    const tx = txn as unknown as typeof sql;
    const [user] = await tx<Array<{ country: string | null; member: boolean }>>`
      SELECT country, NOT (is_guest OR is_ai OR partner_slug IS NOT NULL) AS member FROM users WHERE id = ${userId} FOR NO KEY UPDATE`;
    if (!user?.member) return null;
    const profile = await ensureProfile(tx, userId, user.country);
    const nextChange = new Date(profile.zone_set_at.getTime() + ZONE_CHANGE_DAYS * 86_400_000);
    const firstReport = profile.zone_source !== 'browser';
    if (!firstReport && (profile.time_zone === zone || nextChange > now)) {
      return { timeZone: profile.time_zone, changed: false, zoneChangeFrom: nextChange > now ? nextChange.toISOString() : null };
    }
    // The first browser report (same zone or not) starts the 30-day clock; a change keeps the old zone for late finishes.
    await tx`
      UPDATE reward_profiles
      SET previous_zone = CASE WHEN time_zone = ${zone} THEN previous_zone ELSE time_zone END,
          time_zone = ${zone}, zone_source = 'browser', zone_set_at = ${now}, updated_at = now()
      WHERE user_id = ${userId}`;
    return { timeZone: zone, changed: profile.time_zone !== zone, zoneChangeFrom: new Date(now.getTime() + ZONE_CHANGE_DAYS * 86_400_000).toISOString() };
  }) as Promise<{ timeZone: string; changed: boolean; zoneChangeFrom: string | null } | null>;
}
