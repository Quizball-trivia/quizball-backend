import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { sql, type TransactionSql } from '../../db/index.js';
import { storeRepo } from '../store/store.repo.js';
import { canonicalHelplineId, zoneHelplineSlug } from '../store/game-items.js';
import {
  DAILIES_PER_DAY, FREEZES_MAX, GAMES_PER_DAY, MIN_PLAY_MS, REWARD_HELPLINE, STREAK_EVERY, STREAK_EVERY_COINS,
  addDays, calendarStep, daysBetween, firstFinishCoins, freezesAfterGrants, localDay, matchdayFor, streakRewardsFor, utcDay, type FinishKind,
} from './rewards.rules.js';
import { countryDefaultZone } from './rewards.zones.js';
import { afterRewardFinishInTx } from '../badges/badges.hooks.js';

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
    SELECT to_regclass('public.reward_receipts') IS NOT NULL AND to_regclass('public.reward_pending') IS NOT NULL AS ok`;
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
}

export interface ReceiptView {
  kind: 'first_finish' | 'matchday' | 'streak' | 'streak_30' | 'debut';
  coins: number;
  helplines: number;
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
  helplines: (row.items ?? []).reduce((sum, item) => sum + item.quantity, 0),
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
    receipts: receipts.map(toView),
  };
}

/**
 * Records one server-verified finish and pays what it is owed, once, inside the caller's transaction (the finish's own
 * write commits with its rewards). Locks the account (its users row, then its day rows) so two tabs, a retry or two
 * settlements at once count it once. Null when rewards are off, the tables are missing or the player is not a member
 * (guests, bots, partner identities earn nothing here).
 *
 * - Matchday: the local day (player's zone, §3.2) of the finish; the first verified finish of that day opens it, pays the
 *   calendar step, and extends the streak (milestones once per season; every 30th day 1,500).
 * - First finish: the first finish of `game` on the UTC day pays 75 (+25 good) or a daily 100 (+50 perfect), within
 *   6 games and 3 dailies a UTC day. A replay of the game that day pays nothing.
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
    return { source: input.source, ref: input.ref, game: input.game, outcome: 'not_eligible', reason, coins: 0, matchday: null, receipts: [] };
  }

  const helplineProduct = async (): Promise<{ id: string } | null> => {
    const [product] = await storeRepo.getProductsBySlugsInTx(tx, [zoneHelplineSlug(REWARD_HELPLINE)], { forShare: true });
    return product && product.is_active && canonicalHelplineId(product) ? { id: product.id } : null;
  };
  await grantOwedHelplines(tx, input.userId, helplineProduct);

  const issued: ReceiptRow[] = [];
  let coins = 0;
  let product: { id: string } | null | undefined;
  const issue = async (key: string, kind: ReceiptView['kind'], amount: number, helplinesDue: number, extra: { game?: string | null; local?: string | null; detail?: Record<string, unknown> }) => {
    if (helplinesDue > 0 && product === undefined) product = await helplineProduct();
    // A helpline whose product is off sale is owed (granted: false) and granted by a later finish once it is on sale.
    const items = helplinesDue > 0 ? [{ slug: zoneHelplineSlug(REWARD_HELPLINE), quantity: helplinesDue, granted: Boolean(product) }] : [];
    const [row] = await q<ReceiptRow[]>`
      INSERT INTO reward_receipts (key, user_id, kind, coins, items, game_key, utc_day, local_day, detail, finish_source, finish_ref)
      VALUES (${key}, ${input.userId}, ${kind}, ${amount}, ${q.json(items)}, ${extra.game ?? null}, ${uDay}, ${extra.local ?? null},
              ${q.json((extra.detail ?? {}) as never)}, ${input.source}, ${input.ref})
      ON CONFLICT (key) DO NOTHING
      RETURNING kind, coins, items, game_key, detail`;
    if (!row) return false;
    issued.push(row);
    coins += amount;
    if (product && helplinesDue > 0) await storeRepo.upsertInventoryInTx(tx, input.userId, product.id, helplinesDue);
    else if (helplinesDue > 0) logger.warn({ userId: input.userId, key }, 'Reward helpline owed: product unavailable');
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
    await issue(`matchday:${input.userId}:${label.day}`, 'matchday', step.coins, step.helplines, { local: label.day, detail: { number: opened!.number, step: step.step } });

    await applyFreezes(tx, input.userId, profile, label.day);

    const run = (await runAround(tx, input.userId, label.day))!;
    const [paid] = await q<Array<{ n: number }>>`
      SELECT COUNT(*)::int AS n FROM reward_receipts
      WHERE user_id = ${input.userId} AND kind = 'streak_30' AND local_day BETWEEN ${run.start} AND ${run.end}`;
    const due = streakRewardsFor(run, paid?.n ?? 0);
    if (due.milestones.length > 0) {
      // Keyed by the season running when the milestone day was reached (this finish), not when it was settled; and
      // counted from that season's start: a streak carried over pays 3/7/14 again only after that many Matchdays in it.
      const { season: seasonId, length: inSeason } = await inSeasonLength(tx, input.userId, run, at, zone);
      const season = { id: seasonId };
      for (const m of due.milestones.filter((x) => x.days <= inSeason)) {
        await issue(`streak:${input.userId}:${season.id}:${m.days}`, 'streak', m.coins, m.helplines, { local: label.day, detail: { days: m.days, season: season.id } });
      }
    }
    for (const every of due.every) {
      await issue(`streak30:${input.userId}:${every.reachedOn}`, 'streak_30', STREAK_EVERY_COINS, 0, { local: every.reachedOn, detail: { days: every.days, every: STREAK_EVERY } });
    }
  }

  // Debut: the first verified finish on any route, shown on the existing achievements screen (a member who already
  // holds it from earlier matches gets no receipt, so no sheet says it was just unlocked).
  const [hasDebut] = await q<Array<{ ok: boolean }>>`
    SELECT true AS ok FROM user_achievements WHERE user_id = ${input.userId} AND achievement_id = 'debut_match' AND unlocked_at IS NOT NULL`;
  if (!hasDebut && await issue(`debut:${input.userId}`, 'debut', 0, 0, { game: input.game, local: label.day })) {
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
  let firstOutcome: 'paid' | 'replay' | 'games_cap' | 'dailies_cap';
  if (paidBefore) firstOutcome = 'replay';
  else if (dayRow!.games >= GAMES_PER_DAY) firstOutcome = 'games_cap';
  else if (input.kind === 'daily' && dayRow!.dailies >= DAILIES_PER_DAY) firstOutcome = 'dailies_cap';
  else {
    const pay = firstFinishCoins(input.kind, input.good);
    await issue(firstKey, 'first_finish', pay.base + pay.bonus, 0, { game: input.game, detail: { base: pay.base, bonus: pay.bonus, kind: input.kind } });
    await q`
      UPDATE reward_days SET games = games + 1, dailies = dailies + ${input.kind === 'daily' ? 1 : 0}, updated_at = now()
      WHERE user_id = ${input.userId} AND utc_day = ${uDay}`;
    firstOutcome = 'paid';
  }

  if (coins > 0) {
    await storeRepo.addCoinsInTx(tx, input.userId, coins);
    await q`UPDATE reward_days SET coins = coins + ${coins}, updated_at = now() WHERE user_id = ${input.userId} AND utc_day = ${uDay}`;
  }

  const counted = matchday.isNew || firstOutcome === 'paid';
  const outcome: FinishRewards['outcome'] = counted ? 'counted' : firstOutcome === 'replay' ? 'replay' : 'capped';
  const reason = firstOutcome === 'paid' ? null : firstOutcome;
  await finishRow(outcome, reason, label.day);
  await afterRewardFinishInTx(tx, input.userId, `${input.source}:${input.ref}`, { newMatchday: Boolean(matchday?.isNew), ranked: input.kind === 'ranked', game: input.game, localDay: label.day });
  return { source: input.source, ref: input.ref, game: input.game, outcome, reason, coins, matchday, receipts: issued.map(toView) };
}

/**
 * Streak freezes when a Matchday opens on `day`: this week's free freeze (1 a week, at most 2 held), then a gap since
 * the previous Matchday is covered automatically when the freezes held cover all of it (a gap too long breaks the streak
 * and keeps the freezes). A late Matchday on a day a freeze covered gives that freeze back.
 */
async function applyFreezes(tx: TransactionSql, userId: string, profile: RewardProfile, day: string): Promise<void> {
  const q = db(tx);
  let { freezes, week } = freezesAfterGrants(profile.freezes, profile.freeze_week, day);
  const refunded = await q`DELETE FROM reward_freeze_days WHERE user_id = ${userId} AND local_day = ${day}`;
  if (refunded.count > 0) freezes = Math.min(FREEZES_MAX, freezes + 1);
  const [neighbours] = await q<Array<{ before: string | null; after: string | null }>>`
    SELECT (SELECT MAX(local_day)::text FROM (SELECT local_day FROM reward_matchdays WHERE user_id = ${userId} AND local_day < ${day}
              UNION ALL SELECT local_day FROM reward_freeze_days WHERE user_id = ${userId} AND local_day < ${day}) x) AS before,
           (SELECT MIN(local_day)::text FROM reward_matchdays WHERE user_id = ${userId} AND local_day > ${day}) AS after`;
  const gap = neighbours?.before ? daysBetween(neighbours.before, day) - 1 : 0;
  if (!neighbours?.after && gap >= 1 && gap <= freezes) {
    for (let i = 1; i <= gap; i += 1) {
      await q`INSERT INTO reward_freeze_days (user_id, local_day) VALUES (${userId}, ${addDays(neighbours.before!, i)}) ON CONFLICT DO NOTHING`;
    }
    freezes -= gap;
  }
  await q`UPDATE reward_profiles SET freezes = ${freezes}, freeze_week = ${week}, updated_at = now() WHERE user_id = ${userId}`;
  profile.freezes = freezes;
  profile.freeze_week = week;
}

/** Helplines owed by earlier receipts (their product was off sale then), granted once it is on sale. */
async function grantOwedHelplines(tx: TransactionSql, userId: string, productFor: () => Promise<{ id: string } | null>): Promise<void> {
  const owed = await db(tx)<Array<{ key: string; items: ReceiptRow['items'] }>>`
    SELECT key, items FROM reward_receipts WHERE user_id = ${userId} AND items @> '[{"granted": false}]'::jsonb`;
  if (owed.length === 0) return;
  const product = await productFor();
  if (!product) return;
  for (const receipt of owed) {
    const quantity = receipt.items.filter((item) => item.granted === false).reduce((sum, item) => sum + item.quantity, 0);
    await storeRepo.upsertInventoryInTx(tx, userId, product.id, quantity);
    await db(tx)`UPDATE reward_receipts SET items = ${db(tx).json(receipt.items.map((item) => ({ ...item, granted: true })))} WHERE key = ${receipt.key}`;
  }
}

/** The same, in its own transaction (a finish whose own write already committed, e.g. a ranked settlement). */
export async function recordFinish(input: FinishInput): Promise<FinishRewards | null> {
  if (!isRewardsEnabled()) return null;
  return sql.begin((tx) => recordFinishInTx(tx, input)) as Promise<FinishRewards | null>;
}

/**
 * Records a finish from inside a game's own transaction without ever failing it: on a rewards error the finish is
 * queued in `reward_pending` in the same transaction (a savepoint keeps it usable), so a committed finish is always
 * counted later by the worker.
 */
export async function recordFinishSafely(tx: TransactionSql, input: FinishInput): Promise<FinishRewards | null> {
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

/** Whether a finish was already counted by the rewards (a legacy writer must then never pay it). */
export async function finishCounted(source: string, ref: string): Promise<boolean> {
  if (!(await rewardsReady())) return false;
  const [row] = await sql<Array<{ ok: boolean }>>`SELECT true AS ok FROM reward_finishes WHERE source = ${source} AND ref = ${ref} LIMIT 1`;
  return Boolean(row);
}

export { recorded as recordedFinish };
