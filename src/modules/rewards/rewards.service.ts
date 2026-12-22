import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { sql, type TransactionSql } from '../../db/index.js';
import { storeRepo } from '../store/store.repo.js';
import { RANKED_GAME_COINS } from '../rank/rank.games.js';
import { earnRankedCoins } from '../rank/rank.payout.js';
import {
  GAMES_PER_DAY, MIN_PLAY_MS, RANKED_FINISH_GAMES,
  calendarStep, firstFinishCoins, localDay, matchdayFor, utcDay, type FinishKind,
} from './rewards.rules.js';
import type { OnlineResult } from './streak.rules.js';
import { finishStreak, recordStreakInTx, type FinishStreak } from './streak.service.js';
import { countryDefaultZone } from './rewards.zones.js';
import { afterRewardFinishInTx } from '../badges/badges.hooks.js';
import { recordSeasonXpInTx } from '../season-road/season-road.service.js';

type Q = TransactionSql | typeof sql;
const db = (q?: Q) => (q ?? sql) as typeof sql;

let enabledOverride: boolean | null = null;
let ready = false;
/**
 * SEASON3_REWARDS_ENABLED, once this database has the rewards tables: the new rewards are on and the legacy
 * score / Draft / Guess the Goal payouts are off. Until the tables are known (a replica ahead of its migration), the
 * legacy payouts keep paying, so turning the flag on early never leaves a finish unpaid by both.
 */
export const isRewardsEnabled = (): boolean => enabledOverride ?? (config.SEASON3_REWARDS_ENABLED && ready);
/** Tests only. */
export const setRewardsEnabledForTests = (value: boolean | null): void => { enabledOverride = value; if (value) ready = true; };

/** Whether this database has the rewards tables (checked at boot and until true). */
export async function rewardsReady(q?: Q): Promise<boolean> {
  if (ready) return true;
  const [row] = await db(q)<Array<{ ok: boolean }>>`
    SELECT to_regclass('public.reward_receipts') IS NOT NULL AND to_regclass('public.reward_pending') IS NOT NULL
       AND to_regclass('public.streak_days') IS NOT NULL AND to_regclass('public.streak_ledger') IS NOT NULL AS ok`;
  ready = row?.ok === true;
  return ready;
}

/** One server-observed finish, as the game that observed it reports it. */
export interface FinishInput {
  userId: string;
  /** Where the finish was recorded (e.g. 'pistas', 'draft_free', 'ggt', 'ttt', 'rank:room') and its own id there. */
  source: string;
  ref: string;
  /** The game a first finish is counted against (one per game and UTC day). */
  game: string;
  kind: FinishKind;
  /** The authoritative finish time (never the time it was settled). */
  finishedAt: Date;
  /** The server-issued start, for the minimum play time; null when the game has its own participation rule. */
  startedAt?: Date | null;
  /** This game's minimum play time (default 30 s). */
  minPlayMs?: number;
  /** A server-checked good result (win, solved, perfect). */
  good: boolean;
  /** False when the game's own rule says it was not really played (no answer, walked out). */
  played?: boolean;
  reason?: string;
  /** A match against a queue opponent (person or computer; never a friend room): what it means for the streak. */
  online?: OnlineResult;
}

export interface ReceiptView {
  kind: 'first_finish' | 'matchday' | 'streak' | 'streak_30' | 'debut';
  coins: number;
  game: string | null;
  detail: Record<string, unknown>;
}

export interface FinishRewards {
  source: string;
  ref: string;
  game: string;
  outcome: 'counted' | 'replay' | 'capped' | 'not_eligible';
  reason: string | null;
  coins: number;
  /** The Matchday this finish belongs to (null when it did not count). `isNew`: this finish opened it. */
  matchday: { day: string; number: number; step: number; isNew: boolean } | null;
  /** The daily streak: what this finish did for it (null when it did not count for the streak). */
  streak: FinishStreak | null;
  receipts: ReceiptView[];
}

interface ReceiptRow {
  kind: ReceiptView['kind'];
  coins: number;
  items: Array<{ slug: string; quantity: number; granted?: boolean }>;
  game_key: string | null;
  detail: Record<string, unknown>;
}

const toView = (row: ReceiptRow): ReceiptView => ({
  kind: row.kind,
  coins: row.coins,
  game: row.game_key,
  detail: row.detail ?? {},
});

/** The season running at `at` (its close drain included): its id (0 before the first) and start. */
export async function seasonAt(tx: Q, at: Date = new Date()): Promise<{ id: number; startsAt: Date | null; endsAt: Date | null }> {
  const [known] = await db(tx)<Array<{ ok: boolean }>>`SELECT to_regclass('public.seasons') IS NOT NULL AS ok`;
  if (!known?.ok) return { id: 0, startsAt: null, endsAt: null };
  const [season] = await db(tx)<Array<{ id: number; starts_at: Date; ends_at: Date | null }>>`
    SELECT id, starts_at, ends_at FROM seasons WHERE starts_at <= ${at} AND (ends_at IS NULL OR ${at} < ends_at) ORDER BY starts_at DESC LIMIT 1`;
  return season ? { id: season.id, startsAt: season.starts_at, endsAt: season.ends_at } : { id: 0, startsAt: null, endsAt: null };
}

/** The run's Matchdays inside the season running at `at` (a late finish never counts days past its season's end). */
export async function inSeasonLength(q: Q, userId: string, run: { start: string; end: string; length: number }, at: Date, zone: string): Promise<{ season: number; length: number }> {
  const season = await seasonAt(q, at);
  if (!season.startsAt) return { season: season.id, length: run.length };
  const from = localDay(season.startsAt, zone) > run.start ? localDay(season.startsAt, zone) : run.start;
  const to = season.endsAt && localDay(season.endsAt, zone) < run.end ? localDay(season.endsAt, zone) : run.end;
  return { season: season.id, length: from === run.start && to === run.end ? run.length : await matchdaysBetween(q, userId, from, to) };
}
/** The season a once-per-season reward is keyed by. */
export async function seasonKey(tx: Q, at: Date = new Date()): Promise<number> {
  return (await seasonAt(tx, at)).id;
}

/**
 * The run of consecutive days containing `day`: Matchdays, joined across missed days a streak freeze covered (gaps and
 * islands). `length` counts Matchdays only (a frozen day keeps the streak, it doesn't add to it).
 */
export async function runAround(q: Q, userId: string, day: string): Promise<{ start: string; end: string; length: number } | null> {
  const [run] = await db(q)<Array<{ start: string | null; end: string | null; length: number }>>`
    WITH all_days AS (
      SELECT local_day, true AS played FROM reward_matchdays WHERE user_id = ${userId}
      UNION ALL
      SELECT local_day, false AS played FROM reward_freeze_days WHERE user_id = ${userId}
    ), d AS (
      SELECT local_day, played, local_day - (ROW_NUMBER() OVER (ORDER BY local_day))::int AS grp FROM all_days
    )
    SELECT MIN(local_day)::text AS start, MAX(local_day)::text AS "end", (COUNT(*) FILTER (WHERE played))::int AS length
    FROM d WHERE grp = (SELECT grp FROM d WHERE local_day = ${day} LIMIT 1)`;
  return run?.start && run.end ? { start: run.start, end: run.end, length: run.length } : null;
}

/** Matchdays between two local days (inclusive). */
async function matchdaysBetween(q: Q, userId: string, from: string, to: string): Promise<number> {
  const [row] = await db(q)<Array<{ n: number }>>`
    SELECT COUNT(*)::int AS n FROM reward_matchdays WHERE user_id = ${userId} AND local_day BETWEEN ${from} AND ${to}`;
  return row?.n ?? 0;
}

/** The zone in force at `at`: the profile's, or the one before its last change for a finish from before it. */
export function zoneAt(profile: { time_zone: string; previous_zone: string | null; zone_set_at: Date }, at: Date): string {
  return profile.previous_zone && at < profile.zone_set_at ? profile.previous_zone : profile.time_zone;
}

/** The zone a player's days use: theirs once known, else their country's default, else UTC. Created on first use. */
export interface RewardProfile { time_zone: string; zone_source: string; zone_set_at: Date; previous_zone: string | null; freezes: number; freeze_week: string | null }
export async function ensureProfile(tx: Q, userId: string, country: string | null): Promise<RewardProfile> {
  const fallback = countryDefaultZone(country);
  await db(tx)`
    INSERT INTO reward_profiles (user_id, time_zone, zone_source)
    VALUES (${userId}, ${fallback ?? 'UTC'}, ${fallback ? 'country' : 'default'})
    ON CONFLICT (user_id) DO NOTHING`;
  const [profile] = await db(tx)<RewardProfile[]>`
    SELECT time_zone, zone_source, zone_set_at, previous_zone, freezes, freeze_week::text AS freeze_week FROM reward_profiles WHERE user_id = ${userId}`;
  return profile!;
}

/** What an already-recorded finish counted for (a retry, another tab, a second settlement). */
async function recorded(tx: Q, input: Pick<FinishInput, 'source' | 'ref' | 'userId'>): Promise<FinishRewards | null> {
  const [finish] = await db(tx)<Array<{ game_key: string; outcome: FinishRewards['outcome']; reason: string | null; local_day: string | null }>>`
    SELECT game_key, outcome, reason, local_day::text AS local_day FROM reward_finishes
    WHERE source = ${input.source} AND ref = ${input.ref} AND user_id = ${input.userId}`;
  if (!finish) return null;
  const receipts = await db(tx)<ReceiptRow[]>`
    SELECT kind, coins, items, game_key, detail FROM reward_receipts
    WHERE finish_source = ${input.source} AND finish_ref = ${input.ref} AND user_id = ${input.userId}
    ORDER BY created_at, key`;
  const [day] = finish.local_day
    ? await db(tx)<Array<{ number: number; finish_source: string; finish_ref: string }>>`
        SELECT number, finish_source, finish_ref FROM reward_matchdays WHERE user_id = ${input.userId} AND local_day = ${finish.local_day}`
    : [];
  return {
    source: input.source, ref: input.ref, game: finish.game_key, outcome: finish.outcome, reason: finish.reason,
    coins: receipts.reduce((sum, r) => sum + r.coins, 0),
    matchday: day && finish.local_day
      ? { day: finish.local_day, number: day.number, step: calendarStep(day.number).step, isNew: day.finish_source === input.source && day.finish_ref === input.ref }
      : null,
    streak: await finishStreak(tx, input.userId, input.source, input.ref),
    receipts: receipts.map(toView),
  };
}

/**
 * Records one server-verified finish and pays what it is owed, once, inside the caller's transaction (the finish's own
 * write commits with its rewards). Locks the account (its users row, then its day rows) so two tabs, a retry or two
 * settlements at once count it once. Null when rewards are off, the tables are missing or the player is not a member
 * (guests, bots, partner identities earn nothing here).
 *
 * - Matchday: the local day (player's zone, §3.2) of the finish; the first verified finish of that day opens it (no
 *   coins: Matchdays drive season XP, badges and stickers).
 * - Streak: the day's Sky Shot opens the streak day and pays by the streak length it reaches (`streakDayCoins`).
 * - First finish: the first finish of any other `game` on the UTC day pays a token amount, for at most 4 games a UTC
 *   day. A replay of the game that day pays nothing; a ranked result is paid by the ranked allowance instead.
 */
export async function recordFinishInTx(tx: TransactionSql, input: FinishInput): Promise<FinishRewards | null> {
  if (!isRewardsEnabled() || !(await rewardsReady(tx))) return null;
  const q = db(tx);
  const [user] = await q<Array<{ is_guest: boolean; is_ai: boolean; partner_slug: string | null; inactive: boolean; country: string | null }>>`
    SELECT is_guest, is_ai, partner_slug, country,
           (is_deleted OR deleted_at IS NOT NULL OR pending_deletion_at IS NOT NULL) AS inactive
    FROM users WHERE id = ${input.userId} FOR NO KEY UPDATE`;
  if (!user || user.is_guest || user.is_ai || user.partner_slug || user.inactive) return null;

  const again = await recorded(tx, input);
  if (again) return again;

  const at = input.finishedAt;
  const uDay = utcDay(at);
  const profile = await ensureProfile(tx, input.userId, user.country);

  const finishRow = async (outcome: FinishRewards['outcome'], reason: string | null, local: string | null) => {
    await q`
      INSERT INTO reward_finishes (source, ref, user_id, game_key, kind, finished_at, good, outcome, reason, local_day, utc_day)
      VALUES (${input.source}, ${input.ref}, ${input.userId}, ${input.game}, ${input.kind}, ${at}, ${input.good}, ${outcome}, ${reason}, ${local}, ${uDay})`;
  };

  const tooShort = input.startedAt != null && at.getTime() - input.startedAt.getTime() < (input.minPlayMs ?? MIN_PLAY_MS);
  if (input.played === false || tooShort) {
    const reason = input.played === false ? input.reason ?? 'not_played' : 'too_short';
    await finishRow('not_eligible', reason, null);
    return { source: input.source, ref: input.ref, game: input.game, outcome: 'not_eligible', reason, coins: 0, matchday: null, streak: null, receipts: [] };
  }

  const issued: ReceiptRow[] = [];
  let coins = 0;
  const issue = async (key: string, kind: ReceiptView['kind'], amount: number, extra: { game?: string | null; local?: string | null; detail?: Record<string, unknown> }): Promise<boolean> => {
    const [row] = await q<ReceiptRow[]>`
      INSERT INTO reward_receipts (key, user_id, kind, coins, items, game_key, utc_day, local_day, detail, finish_source, finish_ref)
      VALUES (${key}, ${input.userId}, ${kind}, ${amount}, ${q.json([])}, ${extra.game ?? null}, ${uDay}, ${extra.local ?? null},
              ${q.json((extra.detail ?? {}) as never)}, ${input.source}, ${input.ref})
      ON CONFLICT (key) DO NOTHING
      RETURNING kind, coins, items, game_key, detail`;
    if (!row) return false;
    issued.push(row);
    coins += amount;
    return true;
  };

  // Matchday (account-day): the player's zone in force at the finish; windows never overlap.
  const zone = zoneAt(profile, at);
  const [previous] = await q<Array<{ local_day: string; time_zone: string; ends_at: Date }>>`
    SELECT local_day::text AS local_day, time_zone, ends_at FROM reward_matchdays
    WHERE user_id = ${input.userId} AND first_finish_at <= ${at}
    ORDER BY first_finish_at DESC LIMIT 1`;
  let label = matchdayFor(at, zone, previous ? { localDay: previous.local_day, timeZone: previous.time_zone, endsAt: previous.ends_at } : null);
  if (!label.counted) {
    // A late finish lands before a day already opened by a later one: it can't reach into that day or past it.
    const [later] = await q<Array<{ local_day: string; first_finish_at: Date }>>`
      SELECT local_day::text AS local_day, first_finish_at FROM reward_matchdays
      WHERE user_id = ${input.userId} AND first_finish_at > ${at} ORDER BY first_finish_at LIMIT 1`;
    if (later && label.day >= later.local_day) label = { day: later.local_day, counted: true, endsAt: label.endsAt };
    else if (later && label.endsAt > later.first_finish_at) label = { ...label, endsAt: later.first_finish_at };
  }
  let matchday: FinishRewards['matchday'];
  const [existingDay] = await q<Array<{ number: number }>>`SELECT number FROM reward_matchdays WHERE user_id = ${input.userId} AND local_day = ${label.day}`;
  if (existingDay) {
    matchday = { day: label.day, number: existingDay.number, step: calendarStep(existingDay.number).step, isNew: false };
  } else {
    const [opened] = await q<Array<{ number: number }>>`
      INSERT INTO reward_matchdays (user_id, local_day, time_zone, number, first_finish_at, ends_at, finish_source, finish_ref)
      SELECT ${input.userId}, ${label.day}, ${zone}, COALESCE(MAX(number), 0) + 1, ${at}, ${label.endsAt}, ${input.source}, ${input.ref}
      FROM reward_matchdays WHERE user_id = ${input.userId}
      RETURNING number`;
    const step = calendarStep(opened!.number);
    matchday = { day: label.day, number: opened!.number, step: step.step, isNew: true };
    if (step.coins > 0) await issue(`matchday:${input.userId}:${label.day}`, 'matchday', step.coins, { local: label.day, detail: { number: opened!.number, step: step.step } });
  }

  // The daily streak: an online result that qualifies under the rule in force (its own day windows and lock row).
  const streak = await recordStreakInTx(tx, { userId: input.userId, source: input.source, ref: input.ref, at, online: input.online }, profile, issue);

  // Debut: the first verified finish on any route, shown on the existing achievements screen (a member who already
  // holds it from earlier matches gets no receipt, so no sheet says it was just unlocked).
  const [hasDebut] = await q<Array<{ ok: boolean }>>`
    SELECT true AS ok FROM user_achievements WHERE user_id = ${input.userId} AND achievement_id = 'debut_match' AND unlocked_at IS NOT NULL`;
  if (!hasDebut && await issue(`debut:${input.userId}`, 'debut', 0, { game: input.game, local: label.day })) {
    await q`
      INSERT INTO user_achievements (user_id, achievement_id, progress, unlocked_at)
      VALUES (${input.userId}, 'debut_match', 1, ${at})
      ON CONFLICT (user_id, achievement_id) DO UPDATE
        SET progress = GREATEST(user_achievements.progress, 1),
            unlocked_at = COALESCE(user_achievements.unlocked_at, EXCLUDED.unlocked_at),
            updated_at = now()`;
  }

  // First finish of this game on the UTC day, within the day's caps (the day row is the lock).
  await q`INSERT INTO reward_days (user_id, utc_day) VALUES (${input.userId}, ${uDay}) ON CONFLICT (user_id, utc_day) DO NOTHING`;
  const [dayRow] = await q<Array<{ games: number; dailies: number }>>`
    SELECT games, dailies FROM reward_days WHERE user_id = ${input.userId} AND utc_day = ${uDay} FOR UPDATE`;
  const firstKey = `first:${input.userId}:${uDay}:${input.game}`;
  const [paidBefore] = await q<Array<{ key: string }>>`SELECT key FROM reward_receipts WHERE key = ${firstKey}`;
  let firstOutcome: 'paid' | 'replay' | 'games_cap' | 'elsewhere';
  const pay = firstFinishCoins(input.kind, input.game);
  if (pay.base + pay.bonus === 0) firstOutcome = 'elsewhere';
  else if (paidBefore) firstOutcome = 'replay';
  else if (dayRow!.games >= GAMES_PER_DAY) firstOutcome = 'games_cap';
  else {
    await issue(firstKey, 'first_finish', pay.base + pay.bonus, { game: input.game, detail: { base: pay.base, bonus: pay.bonus, kind: input.kind } });
    await q`
      UPDATE reward_days SET games = games + 1, dailies = dailies + ${input.kind === 'daily' ? 1 : 0}, updated_at = now()
      WHERE user_id = ${input.userId} AND utc_day = ${uDay}`;
    firstOutcome = 'paid';
  }

  // A main ranked mode's queue match the rank layer did not settle: the flat ranked amount, inside the same daily
  // allowance as rated results (so the day's first three ranked games pay, whichever of the three modes they are).
  let rankedOutcome: 'paid' | 'limit' | null = null;
  if (RANKED_FINISH_GAMES.has(input.game)) {
    const earned = await earnRankedCoins(tx, { userId: input.userId, amount: RANKED_GAME_COINS, at, credit: false });
    rankedOutcome = earned.coins > 0 ? 'paid' : 'limit';
    if (earned.coins > 0) await issue(`rankgame:${input.userId}:${input.source}:${input.ref}`, 'first_finish', earned.coins, { game: input.game, detail: { base: earned.coins, bonus: 0, kind: 'ranked_game' } });
  }

  if (coins > 0) {
    await storeRepo.addCoinsInTx(tx, input.userId, coins);
    await q`UPDATE reward_days SET coins = coins + ${coins}, updated_at = now() WHERE user_id = ${input.userId} AND utc_day = ${uDay}`;
  }

  const counted = matchday.isNew || firstOutcome === 'paid' || rankedOutcome === 'paid' || Boolean(streak?.extended);
  // A finish paid elsewhere (a ranked result, the streak game) that changed nothing here is a replay, never "capped".
  const outcome: FinishRewards['outcome'] = counted ? 'counted' : firstOutcome === 'games_cap' || rankedOutcome === 'limit' ? 'capped' : 'replay';
  const reason = rankedOutcome === 'limit' ? 'ranked_limit' : firstOutcome === 'paid' || firstOutcome === 'elsewhere' ? null : firstOutcome;
  await finishRow(outcome, reason, label.day);
  await recordSeasonXpInTx(tx, input, { localDay: label.day });
  await afterRewardFinishInTx(tx, input.userId, `${input.source}:${input.ref}`, { newMatchday: Boolean(matchday?.isNew) || Boolean(streak?.extended), ranked: input.kind === 'ranked', game: input.game, localDay: label.day });
  // Loaded here, not at the top: the stickers module reads rewards and the store, so a static import would be a cycle.
  const { stickersAfterFinishInTx } = await import('../stickers/stickers.service.js');
  await stickersAfterFinishInTx(tx, input.userId, { source: input.source, ref: input.ref, good: input.good, localDay: label.day });
  return { source: input.source, ref: input.ref, game: input.game, outcome, reason, coins, matchday, streak, receipts: issued.map(toView) };
}

/** The same, in its own transaction (a finish whose own write already committed, e.g. a ranked settlement). */
export async function recordFinish(input: FinishInput): Promise<FinishRewards | null> {
  if (!isRewardsEnabled()) return null;
  return sql.begin((tx) => recordFinishInTx(tx, input)) as Promise<FinishRewards | null>;
}

/**
 * Records a finish from inside a game's own transaction without ever failing it: on a rewards error the finish is
 * queued in `reward_pending` in the same transaction (a savepoint keeps it usable), so a committed finish is always
 * counted later by the worker. `mustQueue`: a finish that could not even be queued throws, for a caller that will come
 * back to it (the default lets the game commit without it).
 */
export async function recordFinishSafely(tx: TransactionSql, input: FinishInput, options: { mustQueue?: boolean } = {}): Promise<FinishRewards | null> {
  if (!isRewardsEnabled()) return null;
  const sp = tx as unknown as { savepoint<T>(fn: (sp: TransactionSql) => Promise<T>): Promise<T> };
  try {
    return await sp.savepoint((inner) => recordFinishInTx(inner, input));
  } catch (error) {
    logger.error({ err: error, source: input.source, ref: input.ref }, 'Reward for a finish failed; queued for retry');
    try {
      await sp.savepoint(async (inner) => {
        await db(inner)`
          INSERT INTO reward_pending (source, ref, user_id, input, last_error)
          VALUES (${input.source}, ${input.ref}, ${input.userId}, ${db(inner).json(serialize(input))}, ${String(error instanceof Error ? error.message : error).slice(0, 500)})
          ON CONFLICT (source, ref, user_id) DO NOTHING`;
      });
    } catch (queueError) {
      logger.error({ err: queueError, source: input.source, ref: input.ref }, 'Reward for a finish could not be queued');
      if (options.mustQueue) throw queueError;
    }
    return null;
  }
}

const serialize = (input: FinishInput) => ({ ...input, finishedAt: input.finishedAt.toISOString(), startedAt: input.startedAt ? input.startedAt.toISOString() : null });
const deserialize = (raw: Record<string, unknown>): FinishInput => ({
  ...(raw as unknown as FinishInput),
  finishedAt: new Date(String(raw.finishedAt)),
  startedAt: raw.startedAt ? new Date(String(raw.startedAt)) : null,
});

/** Records a finish whose game already committed (own transaction); on failure it is queued for the worker. */
export async function recordFinishOrQueue(input: FinishInput): Promise<FinishRewards | null> {
  try {
    return await recordFinish(input);
  } catch (error) {
    logger.warn({ err: error, source: input.source, ref: input.ref }, 'Reward for a finish failed; queued for retry');
    await sql`
      INSERT INTO reward_pending (source, ref, user_id, input, last_error)
      VALUES (${input.source}, ${input.ref}, ${input.userId}, ${sql.json(serialize(input))}, ${String(error instanceof Error ? error.message : error).slice(0, 500)})
      ON CONFLICT (source, ref, user_id) DO NOTHING`.catch((queueError) => logger.error({ err: queueError }, 'Reward for a finish could not be queued'));
    return null;
  }
}

/** The worker's pass over queued finishes (idempotent by finish key). */
export async function drainPendingFinishes(limit = 20): Promise<number> {
  if (!isRewardsEnabled()) return 0;
  const due = await sql<Array<{ source: string; ref: string; user_id: string; input: Record<string, unknown>; attempts: number }>>`
    SELECT source, ref, user_id, input, attempts FROM reward_pending WHERE next_attempt_at <= now() ORDER BY next_attempt_at LIMIT ${limit}`;
  let done = 0;
  for (const row of due) {
    try {
      await recordFinish(deserialize(row.input));
      await sql`DELETE FROM reward_pending WHERE source = ${row.source} AND ref = ${row.ref} AND user_id = ${row.user_id}`;
      done += 1;
    } catch (error) {
      const backoffSeconds = Math.min(3_600, 30 * 2 ** Math.min(row.attempts, 7));
      await sql`
        UPDATE reward_pending SET attempts = attempts + 1, last_error = ${String(error instanceof Error ? error.message : error).slice(0, 500)},
          next_attempt_at = now() + make_interval(secs => ${backoffSeconds})
        WHERE source = ${row.source} AND ref = ${row.ref} AND user_id = ${row.user_id}`;
    }
  }
  return done;
}

/** Those of `userIds` whose reward for one finish is still in the queue. */
export async function usersStillQueued(source: string, ref: string, userIds: readonly string[]): Promise<string[]> {
  if (userIds.length === 0) return [];
  const rows = await sql<Array<{ user_id: string }>>`
    SELECT user_id FROM reward_pending WHERE source = ${source} AND ref = ${ref} AND user_id = ANY(${userIds as string[]}::uuid[])`;
  return rows.map((row) => row.user_id);
}

/** The coins the rewards paid each of `userIds` for one finish (a replayed result screen shows what was granted). */
export async function finishCoinsByUser(source: string, ref: string, userIds: readonly string[], q?: Q): Promise<Record<string, number>> {
  if (userIds.length === 0 || !(await rewardsReady(q))) return {};
  const rows = await db(q)<Array<{ user_id: string; coins: number }>>`
    SELECT user_id, SUM(coins)::int AS coins FROM reward_receipts
    WHERE finish_source = ${source} AND finish_ref = ${ref} AND user_id = ANY(${userIds as string[]}::uuid[]) GROUP BY user_id`;
  return Object.fromEntries(rows.map((row) => [row.user_id, row.coins]));
}

/**
 * Whether one finish was the rewards' to pay, and what they paid each of `userIds` (a seat with no receipt was paid
 * nothing). Null: it was settled while the rewards were off, so the game's own amounts apply. Decided by what was
 * recorded for the finish, never by the switch as it stands now (it may have changed since): a recorded or queued
 * finish is the rewards'; with neither, it is theirs only if it ended after they were switched on.
 */
export async function finishPayout(source: string, ref: string, userIds: readonly string[], finishedAt: Date): Promise<Record<string, number> | null> {
  if (!(await rewardsReady())) return null;
  const [recorded] = await sql<Array<{ ok: boolean }>>`SELECT true AS ok FROM reward_finishes WHERE source = ${source} AND ref = ${ref} LIMIT 1`;
  if (recorded) return finishCoinsByUser(source, ref, userIds);
  // Still queued for the rewards (their worker has not recorded it yet): theirs, and nothing is paid so far.
  const [queued] = await sql<Array<{ ok: boolean }>>`SELECT true AS ok FROM reward_pending WHERE source = ${source} AND ref = ${ref} LIMIT 1`;
  if (queued) return {};
  if (!isRewardsEnabled()) return null;
  const [activation] = await sql<Array<{ activated_at: Date }>>`SELECT activated_at FROM reward_activation LIMIT 1`;
  return activation && finishedAt >= activation.activated_at ? {} : null;
}

/** Whether a finish was already counted by the rewards (a legacy writer must then never pay it). */
export async function finishCounted(source: string, ref: string): Promise<boolean> {
  if (!(await rewardsReady())) return false;
  const [row] = await sql<Array<{ ok: boolean }>>`SELECT true AS ok FROM reward_finishes WHERE source = ${source} AND ref = ${ref} LIMIT 1`;
  return Boolean(row);
}

export { recorded as recordedFinish };
