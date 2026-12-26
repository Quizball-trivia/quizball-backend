import { randomUUID } from 'node:crypto';
import { AppError, ErrorCode, NotFoundError } from '../../core/errors.js';
import { sql, type TransactionSql } from '../../db/index.js';
import { utcDay, STREAK_DAY_COINS, STREAK_EVERY, STREAK_EVERY_COINS, addDays, daysBetween, localDay, matchdayFor, nextMidnight, nextStreakTier, streakDayCoins, streakRewardsFor } from './rewards.rules.js';
import {
  STREAK_FREEZE_CAP, STREAK_FREEZE_COINS, STREAK_FREEZE_MILESTONES, STREAK_STARTER_FREEZES,
  canRepair, repairCoins, isCelebration, nextCelebration, qualifies, repairUntilDay, settleGap, weekView, type OnlineResult, type StreakRule, type WeekDayState,
} from './streak.rules.js';
import { RELEASE_TIME_ZONE } from '../daily/daily.calendar.js';
import { ensureProfile, isRewardsEnabled, rewardsReady, seasonAt, zoneAt, type RewardProfile } from './rewards.service.js';
import { storeRepo } from '../store/store.repo.js';
import { recordStreakXpInTx } from '../season-road/season-road.service.js';

type Q = TransactionSql | typeof sql;
/** The cap limits buying only: refunds and milestone freezes may lift the count above it (the column allows 100). */
const FREEZES_HARD_MAX = 100;
const db = (q: Q) => q as typeof sql;

/** The streak's old milestone receipts (`<key>:<user>:<season>:<days>`): no longer written, still in the ledger. */
export const MILESTONE_KEY = 'wstreak';
/** The receipt of one streak day's coins (`<key>:<user>:<day>`): one per account and streak day. */
export const STREAK_DAY_KEY = 'streakday';

let ruleOverride: StreakRule | null = null;
/** Missed days are settled this long after local midnight, so a match that ended just before it has settled. */
export const SETTLE_GRACE_MS = 30 * 60_000;

export const streakRule = (): StreakRule => ruleOverride ?? 'sky_shot';
/** Tests only. */
export const setStreakRuleForTests = (rule: StreakRule | null): void => { ruleOverride = rule; };

let tablesKnown = false;
export async function streakReady(q: Q = sql): Promise<boolean> {
  if (tablesKnown) return true;
  const [row] = await db(q)<Array<{ ok: boolean }>>`SELECT to_regclass('public.streak_days') IS NOT NULL AND to_regclass('public.streak_ledger') IS NOT NULL AS ok`;
  tablesKnown = row?.ok === true;
  return tablesKnown;
}

interface StreakProfileRow {
  freezes: number;
  best: number;
  starter_at: Date | null;
  lost_run_end: string | null;
  lost_day: string | null;
  lost_length: number | null;
}

/** The account's streak row, locked; created on first use with the starter freezes. Caller holds the users row lock. */
async function lockedProfile(tx: Q, userId: string, now: Date): Promise<StreakProfileRow> {
  const [created] = await db(tx)<Array<{ user_id: string }>>`
    INSERT INTO streak_profiles (user_id, freezes, starter_at) VALUES (${userId}, ${STREAK_STARTER_FREEZES}, ${now})
    ON CONFLICT (user_id) DO NOTHING RETURNING user_id`;
  if (created) {
    await db(tx)`
      INSERT INTO streak_ledger (key, user_id, kind, freezes_delta) VALUES (${`starter:${userId}`}, ${userId}, 'starter', ${STREAK_STARTER_FREEZES})
      ON CONFLICT (key) DO NOTHING`;
  }
  const [row] = await db(tx)<StreakProfileRow[]>`
    SELECT freezes, best, starter_at, lost_run_end::text AS lost_run_end, lost_day::text AS lost_day, lost_length
    FROM streak_profiles WHERE user_id = ${userId} FOR UPDATE`;
  return row!;
}

/** The run of consecutive days containing `day` (streak days joined by freeze/repair days); `length` counts streak days. */
async function runAround(q: Q, userId: string, day: string): Promise<{ start: string; end: string; length: number } | null> {
  const [run] = await db(q)<Array<{ start: string | null; end: string | null; length: number }>>`
    WITH all_days AS (
      SELECT local_day, true AS won FROM streak_days WHERE user_id = ${userId}
      UNION ALL
      SELECT local_day, false AS won FROM streak_cover_days WHERE user_id = ${userId}
    ), d AS (
      SELECT local_day, won, local_day - (ROW_NUMBER() OVER (ORDER BY local_day))::int AS grp FROM all_days
    )
    SELECT MIN(local_day)::text AS start, MAX(local_day)::text AS "end", (COUNT(*) FILTER (WHERE won))::int AS length
    FROM d WHERE grp = (SELECT grp FROM d WHERE local_day = ${day} LIMIT 1)`;
  return run?.start && run.end ? { start: run.start, end: run.end, length: run.length } : null;
}

async function streakDaysBetween(q: Q, userId: string, from: string, to: string): Promise<number> {
  const [row] = await db(q)<Array<{ n: number }>>`
    SELECT COUNT(*)::int AS n FROM streak_days WHERE user_id = ${userId} AND local_day BETWEEN ${from} AND ${to}`;
  return row?.n ?? 0;
}

/** The last streak day before `day`, and the last day a freeze or repair kept in a row after it. */
async function lastKept(q: Q, userId: string, before: string): Promise<{ lastDay: string; coveredThrough: string } | null> {
  const [last] = await db(q)<Array<{ d: string | null }>>`
    SELECT MAX(local_day)::text AS d FROM streak_days WHERE user_id = ${userId} AND local_day < ${before}`;
  if (!last?.d) return null;
  const covers = await db(q)<Array<{ d: string }>>`
    SELECT local_day::text AS d FROM streak_cover_days WHERE user_id = ${userId} AND local_day > ${last.d} AND local_day < ${before} ORDER BY local_day`;
  let through = last.d;
  for (const c of covers) {
    if (c.d !== addDays(through, 1)) break;
    through = c.d;
  }
  return { lastDay: last.d, coveredThrough: through };
}

/**
 * Settles the missed days before `today` (still open): freezes cover them when they cover them all; otherwise the
 * streak is lost on the first day nothing could cover and the freezes spent in this gap come back. Returns the days a
 * freeze just covered.
 */
async function settle(tx: Q, userId: string, profile: StreakProfileRow, today: string): Promise<{ covered: string[]; lost: boolean }> {
  const kept = await lastKept(tx, userId, today);
  if (!kept) return { covered: [], lost: false };
  if (profile.lost_run_end && kept.lastDay <= profile.lost_run_end) return { covered: [], lost: true };
  const s = settleGap({ ...kept, today, held: profile.freezes });
  if (s.kind === 'none') return { covered: [], lost: false };
  if (s.kind === 'cover') {
    for (const day of s.days) {
      await db(tx)`INSERT INTO streak_cover_days (user_id, local_day, kind) VALUES (${userId}, ${day}, 'freeze') ON CONFLICT DO NOTHING`;
      await db(tx)`
        INSERT INTO streak_ledger (key, user_id, kind, freezes_delta, local_day) VALUES (${`use:${userId}:${day}:${randomUUID()}`}, ${userId}, 'use', -1, ${day})`;
    }
    profile.freezes -= s.days.length;
    await db(tx)`UPDATE streak_profiles SET freezes = ${profile.freezes}, updated_at = now() WHERE user_id = ${userId}`;
    return { covered: s.days, lost: false };
  }
  const run = await runAround(tx, userId, kept.lastDay);
  const refunded = await db(tx)<Array<{ d: string }>>`
    DELETE FROM streak_cover_days WHERE user_id = ${userId} AND kind = 'freeze' AND local_day > ${kept.lastDay} AND local_day < ${today}
    RETURNING local_day::text AS d`;
  if (refunded.length > 0) {
    await db(tx)`
      INSERT INTO streak_ledger (key, user_id, kind, freezes_delta, local_day, detail)
      VALUES (${`refund-lost:${userId}:${kept.lastDay}:${randomUUID()}`}, ${userId}, 'refund', ${refunded.length}, ${s.lostDay}, ${db(tx).json({ days: refunded.map((r) => r.d) })})`;
  }
  profile.freezes = Math.min(FREEZES_HARD_MAX, profile.freezes + refunded.length);
  profile.lost_run_end = kept.lastDay;
  profile.lost_day = s.lostDay;
  profile.lost_length = run?.length ?? 1;
  await db(tx)`
    UPDATE streak_profiles SET freezes = ${profile.freezes}, lost_run_end = ${kept.lastDay}, lost_day = ${s.lostDay},
      lost_length = ${profile.lost_length}, updated_at = now()
    WHERE user_id = ${userId}`;
  return { covered: [], lost: true };
}

/** A result of this player still settling (a rated match waiting for its settlement, a finish queued for retry). */
async function resultsPending(q: Q, userId: string): Promise<boolean> {
  const [queued] = await db(q)<Array<{ ok: boolean }>>`SELECT true AS ok FROM reward_pending WHERE user_id = ${userId} LIMIT 1`;
  if (queued) return true;
  if (streakRule() === 'sky_shot') return false;
  const [known] = await db(q)<Array<{ ok: boolean }>>`SELECT to_regclass('public.rated_outcomes') IS NOT NULL AS ok`;
  if (!known?.ok) return false;
  const [rated] = await db(q)<Array<{ ok: boolean }>>`
    SELECT true AS ok FROM rated_outcomes WHERE settled_at IS NULL AND seat_user_ids @> ARRAY[${userId}]::uuid[] LIMIT 1`;
  if (rated) return true;
  // Settled but not yet told to the rewards (the listener runs after the settlement commits), or held for review.
  const [unrecorded] = await db(q)<Array<{ ok: boolean }>>`
    SELECT true AS ok FROM rating_changes rc
    WHERE rc.rated_user_id = ${userId} AND rc.seat_user_id = rc.rated_user_id AND rc.event_at > now() - interval '3 days'
      AND NOT EXISTS (SELECT 1 FROM reward_finishes f WHERE f.source = 'rank:' || rc.source AND f.ref = rc.match_id::text AND f.user_id = rc.rated_user_id)
    LIMIT 1`;
  return Boolean(unrecorded);
}

/**
 * The day missed days are settled up to (exclusive): today, or yesterday during the first `SETTLE_GRACE_MS` after
 * midnight (yesterday is still "pending": a match that ended before midnight may still be settling).
 */
async function settleDayFor(q: Q, userId: string, now: Date, zone: string, today: string): Promise<string> {
  const earlier = await dayLabel(q, userId, new Date(now.getTime() - SETTLE_GRACE_MS), zone);
  return earlier.day < today ? addDays(today, -1) : today;
}

/** The streak day window a moment `at` belongs to (same non-overlapping windows as Matchdays). */
async function dayLabel(q: Q, userId: string, at: Date, zone: string): Promise<{ day: string; counted: boolean; endsAt: Date }> {
  const [previous] = await db(q)<Array<{ local_day: string; time_zone: string; ends_at: Date }>>`
    SELECT local_day::text AS local_day, time_zone, ends_at FROM streak_days
    WHERE user_id = ${userId} AND first_at <= ${at} ORDER BY first_at DESC LIMIT 1`;
  let label = matchdayFor(at, zone, previous ? { localDay: previous.local_day, timeZone: previous.time_zone, endsAt: previous.ends_at } : null);
  if (!label.counted) {
    const [later] = await db(q)<Array<{ local_day: string; first_at: Date }>>`
      SELECT local_day::text AS local_day, first_at FROM streak_days WHERE user_id = ${userId} AND first_at > ${at} ORDER BY first_at LIMIT 1`;
    if (later && label.day >= later.local_day) label = { day: later.local_day, counted: true, endsAt: label.endsAt };
    else if (later && label.endsAt > later.first_at) label = { ...label, endsAt: later.first_at };
  }
  return label;
}

export interface FinishStreak {
  day: string;
  /** The streak length on that day (its streak days up to and including it). */
  days: number;
  /** This finish opened the day (the counter ticks up). */
  extended: boolean;
  /** A celebration length reached by this finish. */
  milestone: number | null;
  freezeEarned: boolean;
  /** What that streak day paid (0 when this finish did not open it). */
  coins: number;
}

type Issue = (key: string, kind: 'streak' | 'streak_30', coins: number, extra: { local?: string | null; detail?: Record<string, unknown> }) => Promise<boolean>;

/**
 * The streak step of a recorded, really-played finish (inside recordFinishInTx, under the users row lock): a result
 * that qualifies under the rule in force opens the player's local streak day, after settling the missed days before
 * it. Pays the day's coins by the streak length it reaches, and the milestone freezes.
 */
export async function recordStreakInTx(
  tx: TransactionSql,
  input: { userId: string; source: string; ref: string; at: Date; online?: OnlineResult },
  profile: RewardProfile,
  issue: Issue,
): Promise<FinishStreak | null> {
  const rule = streakRule();
  if (!qualifies(rule, input.online, input.source) || !(await streakReady(tx))) return null;
  const q = db(tx);
  const { userId, at } = input;
  const streak = await lockedProfile(tx, userId, at);
  const zone = rule === 'sky_shot' ? RELEASE_TIME_ZONE : zoneAt(profile, at);
  const label = await dayLabel(tx, userId, at, zone);
  const [existing] = await q<Array<{ n: number }>>`SELECT 1 AS n FROM streak_days WHERE user_id = ${userId} AND local_day = ${label.day}`;
  if (existing) {
    const run = await runAround(tx, userId, label.day);
    return { day: label.day, days: run ? await streakDaysBetween(tx, userId, run.start, label.day) : 1, extended: false, milestone: null, freezeEarned: false, coins: 0 };
  }

  const [later] = await q<Array<{ n: number }>>`SELECT 1 AS n FROM streak_days WHERE user_id = ${userId} AND local_day > ${label.day} LIMIT 1`;
  // A result that ended inside the gap of a loss declared before it arrived: settle that gap again with it.
  const lateForLoss = Boolean(streak.lost_run_end && streak.lost_day && label.day > streak.lost_run_end && label.day <= streak.lost_day);
  const lostBefore = streak.lost_run_end;
  if (lateForLoss) streak.lost_run_end = null;
  const settled = !later || lateForLoss ? await settle(tx, userId, streak, label.day) : { covered: [], lost: false };
  if (lateForLoss && !settled.lost) {
    await q`UPDATE streak_profiles SET lost_run_end = NULL, lost_day = NULL, lost_length = NULL, updated_at = now() WHERE user_id = ${userId}`;
    streak.lost_day = null;
    streak.lost_length = null;
  } else if (lateForLoss) {
    streak.lost_run_end = lostBefore;
  }
  const [cover] = await q<Array<{ kind: string }>>`DELETE FROM streak_cover_days WHERE user_id = ${userId} AND local_day = ${label.day} RETURNING kind`;
  if (cover?.kind === 'freeze') {
    streak.freezes = Math.min(FREEZES_HARD_MAX, streak.freezes + 1);
    await q`
      INSERT INTO streak_ledger (key, user_id, kind, freezes_delta, local_day) VALUES (${`refund-late:${userId}:${label.day}:${randomUUID()}`}, ${userId}, 'refund', 1, ${label.day})`;
  }
  await q`
    INSERT INTO streak_days (user_id, local_day, time_zone, first_at, ends_at, rule, finish_source, finish_ref)
    VALUES (${userId}, ${label.day}, ${zone}, ${at}, ${label.endsAt}, ${rule === 'sky_shot' ? 'play' : rule}, ${input.source}, ${input.ref})`;

  // A day landing before later ones: the gap after it, up to the next recorded day, is settled again too.
  const [next] = await q<Array<{ d: string | null }>>`SELECT MIN(local_day)::text AS d FROM streak_days WHERE user_id = ${userId} AND local_day > ${label.day}`;
  if (next?.d) await settle(tx, userId, streak, next.d);

  const paid = await payRun(tx, userId, streak, label.day, at, zone, issue, { source: input.source, ref: input.ref });
  // The day's coins: by the streak length this day reaches. Keyed by the day, so a retry or a second run never pays twice.
  const coins = streakDayCoins(paid.daysAt);
  const issued = await issue(`${STREAK_DAY_KEY}:${userId}:${label.day}`, 'streak', coins, { local: label.day, detail: { days: paid.daysAt, daily: true } });
  return { day: label.day, days: paid.daysAt, extended: true, milestone: isCelebration(paid.daysAt) ? paid.daysAt : null, freezeEarned: paid.freezeEarned, coins: issued ? coins : 0 };
}

/**
 * What the run through `day` reaches besides the day's coins, once (keys): the 3/7/14 milestones once a season (counted
 * inside the season) and one for every 30 days in a row (dated by the 30th), which pay no coins any more but stay as
 * receipts because the Season Road reads them for milestone XP; and a freeze at 7/30/100/365 in-season days once a
 * season each, even at the cap (the cap limits buying only). Also heals a lost streak the run now joins again, and
 * keeps `best`.
 */
async function payRun(
  tx: Q, userId: string, streak: StreakProfileRow, day: string, at: Date, zone: string, issue: Issue, finish: { source: string; ref: string },
): Promise<{ daysAt: number; freezeEarned: boolean }> {
  const q = db(tx);
  const run = (await runAround(tx, userId, day))!;
  const healed = streak.lost_run_end !== null && run.start <= streak.lost_run_end && day > streak.lost_run_end;
  const daysAt = await streakDaysBetween(tx, userId, run.start, day);
  const season = await seasonAt(tx, at);
  const from = season.startsAt && localDay(season.startsAt, zone) > run.start ? localDay(season.startsAt, zone) : run.start;
  const to = season.endsAt && localDay(season.endsAt, zone) < run.end ? localDay(season.endsAt, zone) : run.end;
  const inSeason = from === run.start && to === run.end ? run.length : await streakDaysBetween(tx, userId, from, to);

  // Own key namespace: the Matchday streak's receipts never block these.
  const [paid] = await q<Array<{ n: number }>>`
    SELECT COUNT(*)::int AS n FROM reward_receipts
    WHERE user_id = ${userId} AND kind = 'streak_30' AND key LIKE 'wstreak30:%' AND local_day BETWEEN ${run.start} AND ${run.end}`;
  const due = streakRewardsFor(run, paid?.n ?? 0);
  for (const m of due.milestones.filter((x) => x.days <= inSeason)) {
    await issue(`${MILESTONE_KEY}:${userId}:${season.id}:${m.days}`, 'streak', m.coins, { local: day, detail: { days: m.days, season: season.id } });
  }
  if (due.every.length > 0) {
    // Owed = one per 30 wins in the run; paid ones are found by date, so joined runs never lose or repeat one.
    const won = (await q<Array<{ d: string }>>`
      SELECT local_day::text AS d FROM streak_days WHERE user_id = ${userId} AND local_day BETWEEN ${run.start} AND ${run.end} ORDER BY local_day`).map((r) => r.d);
    const paidOn = new Set((await q<Array<{ d: string }>>`
      SELECT local_day::text AS d FROM reward_receipts
      WHERE user_id = ${userId} AND kind = 'streak_30' AND key LIKE 'wstreak30:%' AND local_day BETWEEN ${run.start} AND ${run.end}`).map((r) => r.d));
    let owed = Math.floor(run.length / STREAK_EVERY) - paidOn.size;
    for (let k = 1; owed > 0 && k * STREAK_EVERY <= run.length; k += 1) {
      const reachedOn = won[k * STREAK_EVERY - 1]!;
      if (paidOn.has(reachedOn)) continue;
      if (await issue(`wstreak30:${userId}:${reachedOn}`, 'streak_30', STREAK_EVERY_COINS, { local: reachedOn, detail: { days: k * STREAK_EVERY, every: STREAK_EVERY } })) owed -= 1;
    }
  }

  let freezeEarned = false;
  for (const days of STREAK_FREEZE_MILESTONES.filter((d) => d <= inSeason)) {
    const [earned] = await q<Array<{ key: string }>>`
      INSERT INTO streak_ledger (key, user_id, kind, freezes_delta, local_day, detail)
      VALUES (${`earn:${userId}:${season.id}:${days}`}, ${userId}, 'earn', 1, ${day}, ${q.json({ days, season: season.id, source: finish.source, ref: finish.ref })})
      ON CONFLICT (key) DO NOTHING RETURNING key`;
    if (earned) {
      streak.freezes += 1;
      freezeEarned = true;
    }
  }

  await q`
    UPDATE streak_profiles SET freezes = ${streak.freezes}, best = GREATEST(best, ${run.length}),
      lost_run_end = CASE WHEN ${healed} THEN NULL ELSE lost_run_end END,
      lost_day = CASE WHEN ${healed} THEN NULL ELSE lost_day END,
      lost_length = CASE WHEN ${healed} THEN NULL ELSE lost_length END,
      updated_at = now()
    WHERE user_id = ${userId}`;
  if (healed) { streak.lost_run_end = null; streak.lost_day = null; streak.lost_length = null; }
  return { daysAt, freezeEarned };
}

/** What a recorded finish did for the streak (the reward sheet asks after the fact). */
export async function finishStreak(q: Q, userId: string, source: string, ref: string): Promise<FinishStreak | null> {
  if (!(await streakReady(q))) return null;
  const [opened] = await db(q)<Array<{ d: string }>>`
    SELECT local_day::text AS d FROM streak_days WHERE user_id = ${userId} AND finish_source = ${source} AND finish_ref = ${ref}`;
  if (!opened) return null;
  const run = await runAround(q, userId, opened.d);
  const days = run ? await streakDaysBetween(q, userId, run.start, opened.d) : 1;
  const [earned] = await db(q)<Array<{ ok: boolean }>>`
    SELECT true AS ok FROM streak_ledger WHERE user_id = ${userId} AND kind = 'earn' AND detail->>'source' = ${source} AND detail->>'ref' = ${ref} LIMIT 1`;
  const [paid] = await db(q)<Array<{ coins: number }>>`SELECT coins FROM reward_receipts WHERE key = ${`${STREAK_DAY_KEY}:${userId}:${opened.d}`}`;
  return { day: opened.d, days, extended: true, milestone: isCelebration(days) ? days : null, freezeEarned: Boolean(earned), coins: paid?.coins ?? 0 };
}

export interface StreakState {
  rule: StreakRule;
  /** The player's streak day now (their local date, by the same windows as the days). */
  today: string;
  days: number;
  countedToday: boolean;
  best: number;
  freezes: number;
  freezesMax: number;
  freezeCoins: number;
  /** The end of today's streak day (local midnight, or the end of its window). */
  todayEndsAt: string;
  week: Array<{ day: string; state: WeekDayState }>;
  /** Days a freeze kept in the current streak, ending yesterday (the "Streak saved" moment). */
  saved: { days: string[]; freezesLeft: number } | null;
  /** The streak that ended (the "Streak lost" moment and the repair offer). */
  /** `pending`: a result is still settling, so the repair waits (it may not be needed). */
  lost: { days: number; lostDay: string; canRepair: boolean; pending: boolean; repairCoins: number; repairUntil: string } | null;
  nextCelebration: number;
  /**
   * The streak's coins: what today's Sky Shot pays (or paid, once done), the streak length that day makes, the next
   * length that pays more (null at the top) and the whole ladder.
   */
  pay: { today: number; todayDays: number; next: { days: number; coins: number; inDays: number } | null; tiers: Array<{ from: number; coins: number }> };
}

/** The streak's coins for a player on `days`, with today's Sky Shot done or not. */
export function streakPay(days: number, countedToday: boolean): StreakState['pay'] {
  const todayDays = countedToday ? Math.max(1, days) : days + 1;
  const next = nextStreakTier(todayDays);
  return {
    today: streakDayCoins(todayDays),
    todayDays,
    next: next ? { ...next, inDays: next.days - todayDays } : null,
    tiers: STREAK_DAY_COINS.map((tier) => ({ ...tier })),
  };
}

/** The end of local day `day + extra` (at or after `now`), in `zone`. */
function endOfDayAfter(now: Date, zone: string, extra: number): Date {
  let t = nextMidnight(now, zone);
  for (let i = 0; i < extra; i += 1) t = nextMidnight(t, zone);
  return t;
}

/** The caller's streak now, after settling the missed days (inside the read's own transaction, users row locked). */
async function stateInTx(tx: Q, userId: string, profile: RewardProfile, now: Date): Promise<StreakState> {
  const streak = await lockedProfile(tx, userId, now);
  const zone = streakRule() === 'sky_shot' ? RELEASE_TIME_ZONE : zoneAt(profile, now);
  const label = await dayLabel(tx, userId, now, zone);
  const today = label.day;
  const settleDay = label.counted ? today : await settleDayFor(tx, userId, now, zone, today);
  if (!label.counted) await settle(tx, userId, streak, settleDay);

  const kept = await lastKept(tx, userId, today);
  const dead = Boolean(kept && streak.lost_run_end && kept.lastDay <= streak.lost_run_end);
  const aliveFromBefore = Boolean(kept && !dead && daysBetween(kept.coveredThrough, settleDay) <= 1);
  let days = 0;
  if (label.counted) days = (await runAround(tx, userId, today))?.length ?? 1;
  else if (aliveFromBefore) days = (await runAround(tx, userId, kept!.lastDay))?.length ?? 0;

  const monday = addDays(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7));
  const weekDays = await db(tx)<Array<{ d: string }>>`
    SELECT local_day::text AS d FROM streak_days WHERE user_id = ${userId} AND local_day BETWEEN ${monday} AND ${addDays(monday, 6)}`;
  const weekCovers = await db(tx)<Array<{ d: string; kind: 'freeze' | 'repair' }>>`
    SELECT local_day::text AS d, kind FROM streak_cover_days WHERE user_id = ${userId} AND local_day BETWEEN ${monday} AND ${addDays(monday, 6)}`;
  const startedOn = streak.starter_at ? localDay(streak.starter_at, zone) : null;
  const week = weekView({
    today, countedToday: label.counted, streakDays: new Set(weekDays.map((r) => r.d)), covers: new Map(weekCovers.map((r) => [r.d, r.kind])), startedOn,
    pendingDay: settleDay < today && aliveFromBefore ? settleDay : null,
  });

  let saved: StreakState['saved'] = null;
  if (days > 0) {
    const frozen = await db(tx)<Array<{ d: string }>>`
      SELECT local_day::text AS d FROM streak_cover_days
      WHERE user_id = ${userId} AND kind = 'freeze' AND local_day < ${today} AND local_day >= ${addDays(today, -(STREAK_FREEZE_CAP + 1))}
      ORDER BY local_day`;
    const trailing: string[] = [];
    let cursor = addDays(today, -1);
    const set = new Set(frozen.map((r) => r.d));
    while (set.has(cursor)) { trailing.unshift(cursor); cursor = addDays(cursor, -1); }
    if (trailing.length > 0) saved = { days: trailing, freezesLeft: streak.freezes };
  }

  let lost: StreakState['lost'] = null;
  if (streak.lost_day && streak.lost_length != null) {
    const until = repairUntilDay(streak.lost_day);
    const open = canRepair({ lostDay: streak.lost_day, lostLength: streak.lost_length, today });
    const pending = open && await resultsPending(tx, userId);
    lost = {
      days: streak.lost_length,
      lostDay: streak.lost_day,
      canRepair: open && !pending,
      pending,
      repairCoins: repairCoins(streak.lost_length),
      repairUntil: (today <= until ? endOfDayAfter(now, zone, daysBetween(today, until)) : nextMidnight(new Date(`${until}T12:00:00Z`), zone)).toISOString(),
    };
  }

  return {
    rule: streakRule(),
    today,
    days,
    countedToday: label.counted,
    best: Math.max(streak.best, days),
    freezes: streak.freezes,
    freezesMax: STREAK_FREEZE_CAP,
    freezeCoins: STREAK_FREEZE_COINS,
    // A hop west keeps the old day until the new zone's midnight: its window can have ended already.
    todayEndsAt: (label.endsAt > now ? label.endsAt : nextMidnight(now, zone)).toISOString(),
    week,
    saved,
    lost,
    nextCelebration: nextCelebration(days),
    pay: streakPay(days, label.counted),
  };
}

const memberLock = async (tx: Q, userId: string, mode: 'share' | 'wallet') => {
  const [user] = mode === 'wallet'
    ? await db(tx)<Array<{ country: string | null; member: boolean; coins: number }>>`
        SELECT country, NOT (is_guest OR is_ai OR partner_slug IS NOT NULL OR is_deleted OR deleted_at IS NOT NULL OR pending_deletion_at IS NOT NULL) AS member, coins
        FROM users WHERE id = ${userId} FOR UPDATE`
    : await db(tx)<Array<{ country: string | null; member: boolean; coins: number }>>`
        SELECT country, NOT (is_guest OR is_ai OR partner_slug IS NOT NULL OR is_deleted OR deleted_at IS NOT NULL OR pending_deletion_at IS NOT NULL) AS member, coins
        FROM users WHERE id = ${userId} FOR NO KEY UPDATE`;
  return user?.member ? user : null;
};

/** The caller's streak (settled now). Null when the rewards or the streak tables are off, or for a non-member. */
export async function streakState(userId: string, now = new Date()): Promise<StreakState | null> {
  if (!isRewardsEnabled() || !(await rewardsReady()) || !(await streakReady())) return null;
  return sql.begin(async (txn) => {
    const tx = txn as unknown as typeof sql;
    const user = await memberLock(tx, userId, 'share');
    if (!user) return null;
    const profile = await ensureProfile(tx, userId, user.country);
    return stateInTx(tx, userId, profile, now);
  }) as Promise<StreakState | null>;
}

export interface StreakPurchase { state: StreakState; coins: number; replay: boolean }

async function purchase(userId: string, requestId: string, kind: 'buy' | 'repair', now: Date, lostDay: string | null): Promise<StreakPurchase> {
  if (!isRewardsEnabled() || !(await rewardsReady()) || !(await streakReady())) {
    throw new AppError('Streaks are not available', 404, ErrorCode.FEATURE_DISABLED);
  }
  return sql.begin(async (txn) => {
    const tx = txn as unknown as typeof sql;
    const user = await memberLock(tx, userId, 'wallet');
    if (!user) throw new NotFoundError('User not found');
    const key = `${kind}:${userId}:${requestId.toLowerCase()}`;
    const profile = await ensureProfile(tx, userId, user.country);
    const [prior] = await tx<Array<{ key: string }>>`SELECT key FROM streak_ledger WHERE key = ${key}`;
    if (prior) {
      const [w] = await tx<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${userId}`;
      return { state: await stateInTx(tx, userId, profile, now), coins: w!.coins, replay: true };
    }
    const streak = await lockedProfile(tx, userId, now);
    const zone = streakRule() === 'sky_shot' ? RELEASE_TIME_ZONE : zoneAt(profile, now);
    const label = await dayLabel(tx, userId, now, zone);
    if (!label.counted) await settle(tx, userId, streak, await settleDayFor(tx, userId, now, zone, label.day));

    let price: number;
    if (kind === 'buy') {
      if (streak.freezes >= STREAK_FREEZE_CAP) throw new AppError('You already hold the most streak freezes', 409, ErrorCode.FREEZES_FULL, { max: STREAK_FREEZE_CAP });
      price = STREAK_FREEZE_COINS;
    } else {
      if (!streak.lost_day || streak.lost_length == null || !streak.lost_run_end
        || !canRepair({ lostDay: streak.lost_day, lostLength: streak.lost_length, today: label.day })
        || lostDay !== streak.lost_day) {
        throw new AppError('No streak to repair', 409, ErrorCode.NOT_REPAIRABLE);
      }
      if (await resultsPending(tx, userId)) throw new AppError('A result is still being counted', 409, ErrorCode.NOT_REPAIRABLE, { pending: true });
      price = repairCoins(streak.lost_length);
    }
    const [charged] = await tx<Array<{ coins: number }>>`
      UPDATE users SET coins = coins - ${price}, updated_at = now() WHERE id = ${userId} AND coins >= ${price} RETURNING coins`;
    if (!charged) throw new AppError('Not enough coins', 400, ErrorCode.NOT_ENOUGH_COINS, { price });

    if (kind === 'buy') {
      await tx`UPDATE streak_profiles SET freezes = freezes + 1, updated_at = now() WHERE user_id = ${userId}`;
      await tx`INSERT INTO streak_ledger (key, user_id, kind, freezes_delta, coins, local_day) VALUES (${key}, ${userId}, 'buy', 1, ${price}, ${label.day})`;
    } else {
      // The freezes held cover what they can (as they would have), the repair the rest: waiting for a loss to
      // repair it is never cheaper than the freezes.
      const from = addDays(streak.lost_run_end!, 1);
      const to = addDays(label.day, -1);
      const won = new Set((await tx<Array<{ d: string }>>`
        SELECT local_day::text AS d FROM streak_days WHERE user_id = ${userId} AND local_day BETWEEN ${from} AND ${to}
        UNION SELECT local_day::text FROM streak_cover_days WHERE user_id = ${userId} AND local_day BETWEEN ${from} AND ${to}`).map((r) => r.d));
      const gap: string[] = [];
      for (let d = from; d <= to; d = addDays(d, 1)) if (!won.has(d)) gap.push(d);
      const byFreeze = gap.slice(0, Math.min(streak.freezes, gap.length));
      for (const day of gap) {
        const kind = byFreeze.includes(day) ? 'freeze' : 'repair';
        await tx`
          INSERT INTO streak_cover_days (user_id, local_day, kind) VALUES (${userId}, ${day}, ${kind})
          ON CONFLICT (user_id, local_day) DO NOTHING`;
        if (kind === 'freeze') {
          await tx`
            INSERT INTO streak_ledger (key, user_id, kind, freezes_delta, local_day, detail)
            VALUES (${`use:${userId}:${day}:${randomUUID()}`}, ${userId}, 'use', -1, ${day}, ${tx.json({ repair: key })})`;
        }
      }
      if (byFreeze.length > 0) await tx`UPDATE streak_profiles SET freezes = freezes - ${byFreeze.length}, updated_at = now() WHERE user_id = ${userId}`;
      await tx`
        INSERT INTO streak_ledger (key, user_id, kind, coins, local_day, detail)
        VALUES (${key}, ${userId}, 'repair', ${price}, ${label.day}, ${tx.json({ from, to, days: streak.lost_length, freezesUsed: byFreeze.length })})`;
      await tx`UPDATE streak_profiles SET lost_run_end = NULL, lost_day = NULL, lost_length = NULL, updated_at = now() WHERE user_id = ${userId}`;
      const after = await lockedProfile(tx, userId, now);
      // The repaired run reaches the milestones and freezes it would have, exactly as if the days had been kept (same
      // keys). The days the repair covers were not played, so they pay no coins.
      const [last] = await tx<Array<{ d: string }>>`
        SELECT MAX(local_day)::text AS d FROM streak_days WHERE user_id = ${userId} AND local_day <= ${label.day}`;
      const ref = { source: 'streak_repair', ref: requestId.toLowerCase() };
      await payRun(tx, userId, after, last!.d, now, zone, standaloneIssue(tx, userId, ref), ref);
      // A day played after the loss but before this repair was paid as the start of a new streak. It is topped up to
      // what it is worth in the repaired one, so playing first and repairing after never costs the player.
      const run = await runAround(tx, userId, last!.d);
      const playedAfter = await tx<Array<{ d: string }>>`
        SELECT local_day::text AS d FROM streak_days WHERE user_id = ${userId} AND local_day > ${streak.lost_run_end!} AND local_day <= ${label.day} ORDER BY local_day`;
      for (const { d } of playedAfter) {
        const [paid] = await tx<Array<{ coins: number }>>`
          SELECT COALESCE(SUM(coins), 0)::int AS coins FROM reward_receipts
          WHERE user_id = ${userId} AND kind = 'streak' AND local_day = ${d} AND detail->>'daily' = 'true'`;
        const days = run ? await streakDaysBetween(tx, userId, run.start, d) : 1;
        const owed = streakDayCoins(days) - (paid?.coins ?? 0);
        if (owed <= 0) continue;
        const [topUp] = await tx<Array<{ key: string }>>`
          INSERT INTO reward_receipts (key, user_id, kind, coins, items, utc_day, local_day, detail, finish_source, finish_ref)
          VALUES (${`${STREAK_DAY_KEY}-topup:${userId}:${d}`}, ${userId}, 'streak', ${owed}, ${tx.json([])}, (${now}::timestamptz AT TIME ZONE 'UTC')::date, ${d},
                  ${tx.json({ days, daily: true, topUp: true })}, 'streak_repair', ${requestId.toLowerCase()})
          ON CONFLICT (key) DO NOTHING RETURNING key`;
        if (!topUp) continue;
        await storeRepo.addCoinsInTx(txn, userId, owed);
        // Counted in the day's total it is paid on, as every other reward is.
        await tx`
          INSERT INTO reward_days (user_id, utc_day, coins) VALUES (${userId}, (${now}::timestamptz AT TIME ZONE 'UTC')::date, ${owed})
          ON CONFLICT (user_id, utc_day) DO UPDATE SET coins = reward_days.coins + EXCLUDED.coins, updated_at = now()`;
      }
      await recordStreakXpInTx(txn, userId);
    }
    const [wallet] = await tx<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${userId}`;
    return { state: await stateInTx(tx, userId, profile, now), coins: wallet!.coins, replay: false };
  }) as Promise<StreakPurchase>;
}

export const buyStreakFreeze = (userId: string, requestId: string, now = new Date()) => purchase(userId, requestId, 'buy', now, null);
/** Repairs the loss the offer was made for (`lostDay`): a different or ended loss is refused. */
export const repairStreak = (userId: string, requestId: string, lostDay: string, now = new Date()) => purchase(userId, requestId, 'repair', now, lostDay);

/** Writes a streak receipt outside a finish (a repair), keyed like the finish path; credits its coins when it has any. */
function standaloneIssue(tx: Q, userId: string, finish: { source: string; ref: string }): Issue {
  return async (key, kind, coins, extra) => {
    const [row] = await db(tx)<Array<{ key: string }>>`
      INSERT INTO reward_receipts (key, user_id, kind, coins, items, utc_day, local_day, detail, finish_source, finish_ref)
      VALUES (${key}, ${userId}, ${kind}, ${coins}, ${db(tx).json([])}, ${utcDay(new Date())}, ${extra.local ?? null}, ${db(tx).json((extra.detail ?? {}) as never)}, ${finish.source}, ${finish.ref})
      ON CONFLICT (key) DO NOTHING RETURNING key`;
    if (!row) return false;
    if (coins > 0) {
      await storeRepo.addCoinsInTx(tx as TransactionSql, userId, coins);
      await db(tx)`
        INSERT INTO reward_days (user_id, utc_day, coins) VALUES (${userId}, ${utcDay(new Date())}, ${coins})
        ON CONFLICT (user_id, utc_day) DO UPDATE SET coins = reward_days.coins + EXCLUDED.coins, updated_at = now()`;
    }
    return true;
  };
}

/**
 * Of these players, those whose streak still waits for `today` (a streak day): its length so far. Reads only: missed
 * days the held freezes would cover count as kept, and nothing is settled here.
 */
export async function streaksWaiting(userIds: string[], today: string, minDays: number, q: Q = sql): Promise<Map<string, number>> {
  if (userIds.length === 0 || !isRewardsEnabled() || !(await streakReady(q))) return new Map();
  const rows = await db(q)<Array<{ user_id: string; length: number }>>`
    WITH all_days AS (
      SELECT user_id, local_day, true AS won FROM streak_days WHERE user_id = ANY(${userIds}::uuid[])
      UNION ALL
      SELECT user_id, local_day, false AS won FROM streak_cover_days WHERE user_id = ANY(${userIds}::uuid[])
    ), d AS (
      SELECT user_id, local_day, won, local_day - (ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY local_day))::int AS grp FROM all_days
    ), runs AS (
      SELECT user_id, (COUNT(*) FILTER (WHERE won))::int AS length, MAX(local_day) AS "end", MAX(local_day) FILTER (WHERE won) AS last_won
      FROM d GROUP BY user_id, grp
    ), latest AS (
      SELECT DISTINCT ON (user_id) * FROM runs ORDER BY user_id, "end" DESC
    )
    SELECT l.user_id, l.length FROM latest l JOIN streak_profiles p ON p.user_id = l.user_id
    WHERE l."end" < ${today}::date AND ${today}::date - l."end" - 1 <= p.freezes AND l.length >= ${minDays}
      AND (p.lost_run_end IS NULL OR l.last_won > p.lost_run_end)
      AND EXISTS (SELECT 1 FROM sky_shot_days WHERE day = ${today}::date)`;
  return new Map(rows.map((row) => [row.user_id, row.length]));
}

/** Best and current streak for the cabinet ("On Fire"), from the streak days. */
export async function streakBest(q: Q, userId: string): Promise<{ best: number; current: number; currentEnd: string | null } | null> {
  if (!(await streakReady(q))) return null;
  const runs = await db(q)<Array<{ length: number; end: string }>>`
    WITH all_days AS (
      SELECT local_day, true AS won FROM streak_days WHERE user_id = ${userId}
      UNION ALL
      SELECT local_day, false AS won FROM streak_cover_days WHERE user_id = ${userId}
    ), d AS (
      SELECT local_day, won, local_day - (ROW_NUMBER() OVER (ORDER BY local_day))::int AS grp FROM all_days
    )
    SELECT (COUNT(*) FILTER (WHERE won))::int AS length, MAX(local_day)::text AS "end" FROM d GROUP BY grp ORDER BY MAX(local_day) DESC`;
  return { best: runs.reduce((m, r) => Math.max(m, r.length), 0), current: runs[0]?.length ?? 0, currentEnd: runs[0]?.end ?? null };
}

