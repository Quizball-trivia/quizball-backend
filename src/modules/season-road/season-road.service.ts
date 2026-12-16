import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { sql, type TransactionSql } from '../../db/index.js';
import type { Json } from '../../db/types.js';
import { getRequestId } from '../../core/request-context.js';
import { BADGE_BY_KEY, badgesProjecting, badgesVisible } from '../badges/badges.definitions.js';
import { badgesRepo } from '../badges/badges.repo.js';
import { grantEarnedItemInTx, roadRef } from '../items/items.grants.js';
import { PLACEMENT_GAMES, TIER_NAMES, tierOf } from '../rank/rank.formula.js';
import { canonicalHelplineId, isSeason3ItemsEnabled, zoneHelplineSlug } from '../store/game-items.js';
import { storeRepo } from '../store/store.repo.js';
import { isRewardsEnabled, rewardsReady, type FinishInput } from '../rewards/rewards.service.js';
import { manifestEntry, type ManifestEntry } from './game-manifest.js';
import {
  HELPLINE_FALLBACK_COINS, ROAD_BADGE, ROAD_TITLE_BADGE, allRewards, levelForXp, roadByCatalogueSeason, roadForSeason, xpForLevel,
  type RoadDefinition, type RoadReward,
} from './road.definitions.js';
import { roadFlagOn } from './season-road.flags.js';
import { PLACEMENT_XP, STREAK_EVERY, finishXp, peakTierXp, streakXp, type DayState, type FinishXp } from './season-road.rules.js';

export { roadFlagOn, setRoadEnabledForTests } from './season-road.flags.js';

type Q = TransactionSql | typeof sql;
const db = (q?: Q) => (q ?? sql) as typeof sql;

/** SEASON3_ROAD_ENABLED with the rewards ledger on (the Road's XP comes from its finishes). */
export const isRoadEnabled = (): boolean => roadFlagOn() && isRewardsEnabled();

let ready = false;
/** Whether this database has the Road tables (checked until true, like the rewards tables). */
export async function roadReady(q?: Q): Promise<boolean> {
  if (ready) return true;
  const [row] = await db(q)<Array<{ ok: boolean }>>`
    SELECT to_regclass('public.season_xp_ledger') IS NOT NULL AND to_regclass('public.season_road_progress') IS NOT NULL
       AND to_regclass('public.road_reward_receipts') IS NOT NULL AND to_regclass('public.seasons') IS NOT NULL AS ok`;
  ready = row?.ok === true;
  return ready;
}

let failGrantKey: string | null = null;
/** Tests only: the grant of this reward key throws (a crash between the receipt and the grant). */
export const failRoadGrantForTests = (key: string | null): void => {
  failGrantKey = key;
};

export interface RoadSeason { id: number; number: number }

/** The rank season running at `at`, or null. */
export async function seasonOf(q: Q, at: Date): Promise<RoadSeason | null> {
  const [row] = await db(q)<Array<{ id: number; number: number }>>`
    SELECT id, number FROM seasons WHERE starts_at <= ${at} AND (ends_at IS NULL OR ${at} < ends_at) ORDER BY starts_at DESC LIMIT 1`;
  return row ?? null;
}

async function seasonById(q: Q, id: number): Promise<RoadSeason | null> {
  if (!Number.isInteger(id) || id <= 0) return null;
  const [row] = await db(q)<Array<{ id: number; number: number }>>`SELECT id, number FROM seasons WHERE id = ${id}`;
  return row ?? null;
}

const savepoint = <T>(tx: TransactionSql, fn: (sp: TransactionSql) => Promise<T>): Promise<T> =>
  (tx as unknown as { savepoint<R>(f: (sp: TransactionSql) => Promise<R>): Promise<R> }).savepoint(fn);

/* ── XP ─────────────────────────────────────────────────────────────────── */

/** The settlement's own facts behind a ranked finish (rating_changes, kept for good: back-credit reads them too). */
export interface RankedFacts {
  /** The rank season the receipt belongs to (placement and peak are once per game and rank season). */
  seasonId: number;
  seasonNumber: number;
  /** The same pair a 3rd time in 24 h (repeat factor below 1). */
  repeat: boolean;
  placementDone: boolean;
  /** The 1-based tier of the RP after this match, once placed (null during placement). */
  tier: number | null;
}

let rankKnown = false;
/** The ranked facts of these finishes (rank:* sources), in one read; keyed `source|ref`. */
async function rankedFactsInTx(q: Q, userId: string, finishes: Array<{ source: string; ref: string }>): Promise<Map<string, RankedFacts>> {
  const out = new Map<string, RankedFacts>();
  const ranked = finishes.filter((f) => f.source.startsWith('rank:'));
  if (ranked.length === 0) return out;
  if (!rankKnown) {
    const [row] = await db(q)<Array<{ ok: boolean }>>`SELECT to_regclass('public.rating_changes') IS NOT NULL AS ok`;
    if (!row?.ok) return out;
    rankKnown = true;
  }
  const rows = await db(q)<Array<{ source: string; ref: string; season_id: number; season_number: number; game_key: string; repeat_factor: number; placement_game_no: number | null; new_rp: number }>>`
    SELECT DISTINCT ON (k.source, k.ref) k.source, k.ref, rc.season_id, se.number AS season_number, rc.game_key, rc.repeat_factor, rc.placement_game_no, rc.new_rp
    FROM unnest(${ranked.map((f) => f.source)}::text[], ${ranked.map((f) => f.ref)}::text[]) AS k(source, ref)
    JOIN rating_changes rc ON rc.rated_user_id = ${userId} AND rc.source = substr(k.source, 6) AND rc.match_id::text = k.ref
    JOIN seasons se ON se.id = rc.season_id
    ORDER BY k.source, k.ref`;
  for (const rc of rows) {
    const placed = rc.placement_game_no === null || rc.placement_game_no >= PLACEMENT_GAMES;
    out.set(`${rc.source}|${rc.ref}`, {
      seasonId: rc.season_id,
      seasonNumber: rc.season_number,
      repeat: Number(rc.repeat_factor) < 1,
      placementDone: rc.placement_game_no === PLACEMENT_GAMES,
      tier: placed ? TIER_NAMES.indexOf(tierOf(rc.game_key, rc.new_rp)) + 1 : null,
    });
  }
  return out;
}

export interface FinishContext {
  entry: ManifestEntry;
  good: boolean;
  matchdayOpened: boolean;
  debut: boolean;
  ranked: RankedFacts | null;
}

/** One finish's XP given the Matchday day so far (moves the day on). */
export function stepDay(day: DayState, c: FinishContext): FinishXp & { n: number } {
  const n = day.n + 1;
  const parts = finishXp({
    n, length: c.entry.length, good: c.good, firstOfGame: !day.games.has(c.entry.game), gamesBefore: day.games.size,
    matchdayOpened: c.matchdayOpened, debut: c.debut, repeat: c.ranked?.repeat ?? false,
  });
  day.n = n;
  day.games.add(c.entry.game);
  return { ...parts, n };
}

async function dayStateInTx(tx: TransactionSql, userId: string, localDay: string): Promise<DayState> {
  const [row] = await db(tx)<Array<{ n: number; games: string[] }>>`
    SELECT COUNT(*)::int AS n, COALESCE(array_agg(DISTINCT game_key) FILTER (WHERE game_key IS NOT NULL), '{}') AS games
    FROM season_xp_ledger WHERE user_id = ${userId} AND kind = 'finish' AND local_day = ${localDay}`;
  return { n: row?.n ?? 0, games: new Set(row?.games ?? []) };
}

/** Placement completed (+200) and every tier reached (each once per game and rank season). Returns the XP written. */
async function creditRankedExtrasInTx(
  tx: TransactionSql, userId: string, season: RoadSeason, game: string, facts: RankedFacts, localDay: string, at: Date, backfilled: boolean,
): Promise<number> {
  const rows: Array<{ source: string; ref: string; xp: number; tier: number | null }> = [];
  if (facts.placementDone) rows.push({ source: 'placement', ref: `${game}:S${facts.seasonId}`, xp: PLACEMENT_XP, tier: null });
  for (let t = 2; t <= (facts.tier ?? 0); t++) rows.push({ source: 'peak', ref: `${game}:S${facts.seasonId}:t${t}`, xp: peakTierXp(t), tier: t });
  if (rows.length === 0) return 0;
  const written = await db(tx)<Array<{ xp: number }>>`
    INSERT INTO season_xp_ledger (user_id, season_id, source, ref, kind, game_key, local_day, xp, detail, occurred_at, backfilled)
    SELECT ${userId}, ${season.id}, r.source, r.ref, r.source, ${game}, ${localDay}, r.xp,
           jsonb_build_object('rankSeason', ${facts.seasonId}::int, 'tier', r.tier), ${at}, ${backfilled}
    FROM unnest(${rows.map((r) => r.source)}::text[], ${rows.map((r) => r.ref)}::text[], ${rows.map((r) => r.xp)}::int[], ${rows.map((r) => r.tier)}::int[])
      AS r(source, ref, xp, tier)
    ON CONFLICT DO NOTHING RETURNING xp`;
  return written.reduce((sum, r) => sum + r.xp, 0);
}

/** The finish outcomes the Road counts (the hook runs for each; not_eligible never reaches it). */
export const XP_OUTCOMES = ['counted', 'capped', 'replay'];

interface DayFinish {
  source: string; ref: string; game_key: string; finished_at: Date; good: boolean; opened: boolean; debut: boolean;
  season_id: number | null; season_number: number | null;
}

export interface DayCredit {
  /** Finishes credited now. */
  finishes: number;
  /** XP added (finishes and their ranked extras). */
  xp: number;
  /** Finishes outside the manifest or any season (no XP). */
  skipped: number;
}

/**
 * Credits the member's Matchday day under their row lock: every eligible finish of it still without XP, after the
 * ones already credited (their XP is final, never re-counted), in the order they were recorded, and the live finish
 * (`last`) after them; then the season's XP and its level-ups once. Live finishes and back-credit both go through here,
 * so a day is always counted in one order: what the lock serialised, then what was recorded while the Road was off.
 */
export async function creditDayInTx(tx: TransactionSql, userId: string, localDay: string, last?: { source: string; ref: string }): Promise<DayCredit> {
  const q = db(tx);
  const out: DayCredit = { finishes: 0, xp: 0, skipped: 0 };
  const finishes = await q<DayFinish[]>`
    SELECT f.source, f.ref, f.game_key, f.finished_at, f.good,
           EXISTS (SELECT 1 FROM reward_matchdays m WHERE m.user_id = f.user_id AND m.finish_source = f.source AND m.finish_ref = f.ref) AS opened,
           EXISTS (SELECT 1 FROM reward_receipts r WHERE r.user_id = f.user_id AND r.kind = 'debut' AND r.finish_source = f.source AND r.finish_ref = f.ref) AS debut,
           s.id AS season_id, s.number AS season_number
    FROM reward_finishes f
    LEFT JOIN LATERAL (
      SELECT id, number FROM seasons WHERE starts_at <= f.finished_at AND (ends_at IS NULL OR f.finished_at < ends_at) ORDER BY starts_at DESC LIMIT 1
    ) s ON true
    WHERE f.user_id = ${userId} AND f.local_day = ${localDay} AND f.outcome = ANY(${XP_OUTCOMES})
      AND NOT EXISTS (SELECT 1 FROM season_xp_ledger l WHERE l.user_id = f.user_id AND l.source = f.source AND l.ref = f.ref)
    ORDER BY (f.source = ${last?.source ?? ''} AND f.ref = ${last?.ref ?? ''}), f.created_at, f.finished_at, f.source, f.ref`;
  if (finishes.length === 0) return out;
  const day = await dayStateInTx(tx, userId, localDay);
  const facts = await rankedFactsInTx(tx, userId, finishes);
  const moved = new Map<number, { season: RoadSeason; xp: number }>();
  for (const f of finishes) {
    const entry = manifestEntry(f.source, f.game_key);
    const ranked = facts.get(`${f.source}|${f.ref}`) ?? null;
    // A rated match counts in the rank season it was admitted to (a match still running when its season closed ends
    // after `ends_at`); any other finish in the season running when it finished.
    const season: RoadSeason | null = !entry ? null : ranked ? { id: ranked.seasonId, number: ranked.seasonNumber } : f.season_id !== null ? { id: f.season_id, number: f.season_number! } : null;
    if (!entry || !season) {
      out.skipped += 1;
      continue;
    }
    const backfilled = !(last && f.source === last.source && f.ref === last.ref);
    const parts = stepDay(day, { entry, good: f.good, matchdayOpened: f.opened, debut: f.debut, ranked });
    const [inserted] = await q`
      INSERT INTO season_xp_ledger (user_id, season_id, source, ref, kind, game_key, local_day, xp, detail, occurred_at, backfilled)
      VALUES (${userId}, ${season.id}, ${f.source}, ${f.ref}, 'finish', ${entry.game}, ${localDay}, ${parts.total},
              ${q.json({ ...parts, mode: entry.mode, length: entry.length } as unknown as Json)}, ${f.finished_at}, ${backfilled})
      ON CONFLICT DO NOTHING RETURNING 1`;
    if (!inserted) continue;
    let xp = parts.total;
    if (ranked) xp += await creditRankedExtrasInTx(tx, userId, season, entry.game, ranked, localDay, f.finished_at, backfilled);
    const sum = moved.get(season.id) ?? { season, xp: 0 };
    sum.xp += xp;
    moved.set(season.id, sum);
    out.finishes += 1;
  }
  for (const { season, xp } of moved.values()) {
    await addXpInTx(tx, userId, season, xp);
    out.xp += xp;
  }
  return out;
}

/**
 * Streak milestones, as the streak service resolved them (reward_receipts, the win streak's own keys): 3 / 7 / 14 once
 * a season (keyed by season), every 30 by the day it was reached; whether issued by a finish, a late result joining a
 * run, or a repair (each calls this under the member's lock; the Road read and back-credit sweep too). Each receipt
 * pays its XP once (ledger ref = the receipt key).
 */
export async function creditStreakMilestonesInTx(tx: TransactionSql, userId: string, backfilled = false): Promise<number> {
  const q = db(tx);
  const rows = await q<Array<{ key: string; kind: 'streak' | 'streak_30'; local_day: string | null; detail: { days?: number; season?: number }; created_at: Date; won_at: Date | null }>>`
    SELECT r.key, r.kind, r.local_day::text AS local_day, r.detail, r.created_at,
           (SELECT d.first_at FROM streak_days d WHERE d.user_id = r.user_id AND d.local_day = r.local_day) AS won_at
    FROM reward_receipts r
    WHERE r.user_id = ${userId} AND r.kind IN ('streak', 'streak_30') AND r.key LIKE 'wstreak%'
      AND NOT EXISTS (SELECT 1 FROM season_xp_ledger l WHERE l.user_id = r.user_id AND l.source = 'streak' AND l.ref = r.key)
    ORDER BY r.created_at`;
  const gained = new Map<number, { season: RoadSeason; xp: number }>();
  for (const r of rows) {
    const days = Number(r.detail?.days ?? 0);
    const xp = r.kind === 'streak_30' ? STREAK_EVERY.xp : streakXp(days);
    if (xp <= 0) continue;
    // Every 30: the season of the win that reached it (the day's first qualifying win).
    const season = r.kind === 'streak' ? await seasonById(tx, Number(r.detail?.season ?? 0)) : r.won_at ? await seasonOf(tx, r.won_at) : null;
    if (!season) continue;
    const [written] = await q`
      INSERT INTO season_xp_ledger (user_id, season_id, source, ref, kind, local_day, xp, detail, occurred_at, backfilled)
      VALUES (${userId}, ${season.id}, 'streak', ${r.key}, 'streak', ${r.local_day}, ${xp}, ${q.json({ days, kind: r.kind })}, ${r.won_at ?? r.created_at}, ${backfilled})
      ON CONFLICT DO NOTHING RETURNING 1`;
    if (!written) continue;
    const sum = gained.get(season.id) ?? { season, xp: 0 };
    sum.xp += xp;
    gained.set(season.id, sum);
  }
  let total = 0;
  for (const { season, xp } of gained.values()) {
    await addXpInTx(tx, userId, season, xp);
    total += xp;
  }
  return total;
}

/** Adds XP to the season and, for every level crossed, writes one receipt per reward (same transaction). */
export async function addXpInTx(tx: TransactionSql, userId: string, season: RoadSeason, xp: number): Promise<{ xp: number; level: number }> {
  const q = db(tx);
  const add = Math.max(0, xp);
  const [row] = await q<Array<{ xp: number; level: number }>>`
    INSERT INTO season_road_progress (user_id, season_id, xp, level) VALUES (${userId}, ${season.id}, ${add}, 1)
    ON CONFLICT (user_id, season_id) DO UPDATE SET xp = season_road_progress.xp + ${add}, updated_at = now()
    RETURNING xp, level`;
  const level = levelForXp(row!.xp);
  if (level > row!.level) {
    await q`UPDATE season_road_progress SET level = ${level} WHERE user_id = ${userId} AND season_id = ${season.id}`;
    const road = roadForSeason(season.number);
    if (road) await writeReceiptsInTx(tx, userId, season.id, road, row!.level + 1, level);
  }
  return { xp: row!.xp, level: Math.max(level, row!.level) };
}

async function writeReceiptsInTx(tx: TransactionSql, userId: string, seasonId: number, road: RoadDefinition, from: number, to: number): Promise<void> {
  const rows: Array<{ level: number; reward: RoadReward }> = [];
  for (let level = Math.max(2, from); level <= Math.min(to, road.lastLevel); level++) for (const reward of road.rewardsAt(level)) rows.push({ level, reward });
  if (rows.length === 0) return;
  await db(tx)`
    INSERT INTO road_reward_receipts (user_id, season_id, road_season, level, reward_key, kind, coins)
    SELECT ${userId}, ${seasonId}, ${road.season}, r.level, r.key, r.kind, r.coins
    FROM unnest(${rows.map((r) => r.level)}::int[], ${rows.map((r) => r.reward.key)}::text[], ${rows.map((r) => r.reward.kind)}::text[],
                ${rows.map((r) => (r.reward.kind === 'coins' ? r.reward.coins : 0))}::int[]) AS r(level, key, kind, coins)
    ON CONFLICT (user_id, season_id, level, reward_key) DO NOTHING`;
}

/** Receipts every reached level should have (a definition that gained a reward later, a lost write). */
async function reconcileReceiptsInTx(tx: TransactionSql, userId: string): Promise<void> {
  const rows = await db(tx)<Array<{ season_id: number; level: number; number: number | null }>>`
    SELECT p.season_id, p.level, s.number FROM season_road_progress p LEFT JOIN seasons s ON s.id = p.season_id WHERE p.user_id = ${userId}`;
  for (const row of rows) {
    const road = row.number === null ? null : roadForSeason(row.number);
    if (road && row.level >= 2) await writeReceiptsInTx(tx, userId, row.season_id, road, 2, row.level);
  }
}

/* ── grants ─────────────────────────────────────────────────────────────── */

interface ReceiptRow {
  id: string;
  season_id: number;
  road_season: number;
  level: number;
  reward_key: string;
  kind: RoadReward['kind'];
}

const rewardOf = (r: Pick<ReceiptRow, 'road_season' | 'level' | 'reward_key'>): RoadReward | null =>
  roadByCatalogueSeason(r.road_season)?.rewardsAt(r.level).find((x) => x.key === r.reward_key) ?? null;

/** Did the member finish Quiz Match in this season (the Road helpline's swap rule)? */
async function playedQuizMatchIn(q: Q, userId: string, seasonId: number): Promise<boolean> {
  const [known] = await db(q)<Array<{ ok: boolean; rank: boolean }>>`
    SELECT to_regclass('public.reward_finishes') IS NOT NULL AND to_regclass('public.seasons') IS NOT NULL AS ok, to_regclass('public.rating_changes') IS NOT NULL AS rank`;
  if (!known?.ok) return false;
  const inWindow = sql`f.finished_at >= s.starts_at AND (s.ends_at IS NULL OR f.finished_at < s.ends_at)`;
  // A rated match counts in the rank season it was admitted to, as for its XP (creditDayInTx).
  const [row] = await db(q)<Array<{ ok: boolean }>>`
    SELECT true AS ok FROM reward_finishes f JOIN seasons s ON s.id = ${seasonId}
    WHERE f.user_id = ${userId} AND f.game_key = 'ranked:zone_match' AND f.outcome <> 'not_eligible'
      AND ${known.rank ? sql`COALESCE((
            SELECT rc.season_id = s.id FROM rating_changes rc
            WHERE rc.rated_user_id = f.user_id AND rc.source = substr(f.source, 6) AND rc.match_id::text = f.ref LIMIT 1), ${inWindow})` : inWindow}
    LIMIT 1`;
  return Boolean(row);
}

async function addCoinsLogged(q: TransactionSql, userId: string, coins: number, receipt: ReceiptRow, why: string): Promise<void> {
  if (!(await storeRepo.addCoinsInTx(q, userId, coins))) throw new Error('Road coins not credited');
  await storeRepo.insertTransactionLogInTx(q, {
    eventType: 'fulfillment_succeeded',
    outcome: 'success',
    userId,
    coinsDelta: coins,
    reason: 'season_road_reward',
    requestId: getRequestId(),
    metadata: { receiptId: receipt.id, seasonId: receipt.season_id, level: receipt.level, reward: receipt.reward_key, why } as unknown as Json,
  });
}

/** One owed reward; null leaves it owed (its switch is off or its product is missing). */
async function grantOne(q: TransactionSql, userId: string, receipt: ReceiptRow, reward: RoadReward): Promise<{ coins: number; detail: Record<string, unknown> } | null> {
  if (failGrantKey === reward.key) throw new Error('Road grant failed (test)');
  switch (reward.kind) {
    case 'skin': {
      if (!isSeason3ItemsEnabled()) return null;
      const [product] = await db(q)<Array<{ id: string }>>`
        SELECT id FROM store_products WHERE slug = ${reward.slug} AND type = 'cosmetic' AND metadata->'earn'->>'source' = 'road'`;
      if (!product) {
        logger.warn({ userId, slug: reward.slug }, 'Road item missing from the catalogue; left owed');
        return null;
      }
      // The earn receipt is written even when the member already holds the item (the pass): a refund keeps it then.
      const added = await grantEarnedItemInTx(q, userId, product.id, roadRef(receipt.road_season));
      return { coins: 0, detail: { added } };
    }
    case 'title':
    case 'badge': {
      if (!badgesProjecting()) return null;
      const badgeKey = reward.kind === 'title' ? ROAD_TITLE_BADGE : ROAD_BADGE;
      const [season] = await db(q)<Array<{ number: number }>>`SELECT number FROM seasons WHERE id = ${receipt.season_id}`;
      if (!season) return null;
      const scopeKey = `S${season.number}`;
      await badgesRepo.upsertGrant(q, {
        userId, badgeKey, scopeKey, grade: reward.grade, ruleVersion: BADGE_BY_KEY.get(badgeKey)!.ruleVersion,
        sourceRef: `road:${receipt.id}`, evidence: { level: receipt.level },
      });
      const [grant] = await db(q)<Array<{ id: string; grade: number }>>`
        SELECT id, grade FROM badge_grants WHERE user_id = ${userId} AND badge_key = ${badgeKey} AND scope_key = ${scopeKey} AND revoked_at IS NULL`;
      if (!grant || grant.grade < reward.grade) return null;
      return { coins: 0, detail: { grant: grant.id } };
    }
    case 'coins':
      await addCoinsLogged(q, userId, reward.coins, receipt, 'level');
      return { coins: reward.coins, detail: {} };
    case 'helpline': {
      // Owed while Season 3 items are off (both outcomes: the swap is decided when it is handed over).
      if (!isSeason3ItemsEnabled()) return null;
      if (!(await playedQuizMatchIn(q, userId, receipt.season_id))) {
        await addCoinsLogged(q, userId, HELPLINE_FALLBACK_COINS, receipt, 'helpline_swap');
        return { coins: HELPLINE_FALLBACK_COINS, detail: { swapped: true } };
      }
      const [product] = await storeRepo.getProductsBySlugsInTx(q, [zoneHelplineSlug(reward.helpline)]);
      if (!product || !product.is_active || canonicalHelplineId(product) !== reward.helpline) return null;
      await storeRepo.upsertInventoryInTx(q, userId, product.id, 1);
      return { coins: 0, detail: { helpline: reward.helpline } };
    }
  }
}

/**
 * Grants every owed Road receipt of the member, each in its own savepoint (a failure leaves that one owed and never
 * fails the caller). The caller holds the member's row lock.
 */
export async function grantOwedInTx(tx: TransactionSql, userId: string): Promise<number> {
  const owed = await db(tx)<ReceiptRow[]>`
    SELECT id, season_id, road_season, level, reward_key, kind FROM road_reward_receipts
    WHERE user_id = ${userId} AND granted_at IS NULL ORDER BY season_id, level, reward_key`;
  let granted = 0;
  for (const receipt of owed) {
    const reward = rewardOf(receipt);
    if (!reward) continue;
    try {
      const done = await savepoint(tx, async (sp) => {
        const result = await grantOne(sp, userId, receipt, reward);
        if (!result) return false;
        await db(sp)`
          UPDATE road_reward_receipts SET granted_at = now(), coins = ${result.coins}, detail = detail || ${db(sp).json(result.detail as Json)}
          WHERE id = ${receipt.id} AND granted_at IS NULL`;
        return true;
      });
      if (done) granted += 1;
    } catch (error) {
      logger.warn({ err: error, userId, receipt: receipt.id }, 'Road reward not granted; left owed');
    }
  }
  return granted;
}

/* ── the finish hook ────────────────────────────────────────────────────── */

export interface FinishFacts {
  /** The finish's Matchday day (reward_finishes.local_day). */
  localDay: string;
}

/**
 * Called once by recordFinishInTx, under the member's row lock, after its reward_finishes row is written (a true replay
 * never reaches here): the finish's Matchday day (any earlier finish of it the Road missed first, then this one), then
 * the streak milestones the streak service resolved, then anything still owed.
 */
export async function recordSeasonXpInTx(tx: TransactionSql, input: FinishInput, facts: FinishFacts): Promise<void> {
  if (!roadFlagOn() || !(await roadReady(tx))) return;
  await creditDayInTx(tx, input.userId, facts.localDay, { source: input.source, ref: input.ref });
  await creditStreakMilestonesInTx(tx, input.userId);
  await grantOwedInTx(tx, input.userId);
}

/**
 * A streak repair's hook (streak.service), under the member's lock: the milestones it reached, then anything owed. A
 * failure never fails the paid repair (the milestone stays without XP; the Road read and back-credit pick it up).
 */
export async function recordStreakXpInTx(tx: TransactionSql, userId: string): Promise<void> {
  if (!roadFlagOn() || !(await roadReady(tx))) return;
  try {
    await savepoint(tx, async (sp) => {
      await creditStreakMilestonesInTx(sp, userId);
      await grantOwedInTx(sp, userId);
    });
  } catch (error) {
    logger.warn({ err: error, userId }, 'Road streak XP not credited at repair; left for the catch-up');
  }
}

/* ── the Road read ──────────────────────────────────────────────────────── */

export type RewardState = 'locked' | 'earned' | 'pass';

export interface RoadEquip { method: 'PUT'; path: string; body: Record<string, unknown> }

export interface RoadRewardView {
  key: string;
  kind: RoadReward['kind'];
  state: RewardState;
  /** Earned but not handed over yet (its switch is off): granted on the next finish or read. */
  owed: boolean;
  slug?: string;
  game?: 'zone_match' | 'profile';
  slot?: string;
  itemId?: string;
  titleId?: string;
  grade?: number;
  coins?: number;
  helpline?: string;
  /** A Road helpline paid as 100 coins (no Quiz Match finish this season). */
  swapped?: boolean;
  /** The earned record a title or the badge points at (`grant:<id>`): the title equip ref and the pin ref. */
  ref?: string | null;
  /** The ownership-checked write that equips it, while it is held and its switch is on. */
  equip?: RoadEquip | null;
}

export interface RoadView {
  enabled: true;
  seasonId: number | null;
  /** The catalogue season the Road's items belong to (null: this season has no Road). */
  roadSeason: number | null;
  xp: number;
  level: number;
  maxLevel: number;
  /** XP at which the current level was reached, and the next level's threshold (null at the last level). */
  levelXp: number;
  nextLevelXp: number | null;
  complete: boolean;
  passOwned: boolean;
  coinPass?: { slug: string; price: number };
  levels: Array<{ level: number; xp: number; rewards: RoadRewardView[] }>;
}

export type RoadResponse = { enabled: false } | RoadView;

function equipFor(reward: Extract<RoadReward, { kind: 'skin' }>): RoadEquip {
  if (reward.game === 'zone_match') return { method: 'PUT', path: '/api/v1/zone-match/loadout', body: { [reward.slot]: reward.itemId } };
  if (reward.slot === 'card_animation') return { method: 'PUT', path: '/api/v1/profile-items/card-animations', body: { animation: reward.itemId, on: true } };
  return { method: 'PUT', path: '/api/v1/profile-items/loadout', body: { [reward.slot]: reward.itemId } };
}

/** A completed, not refunded Season Pass purchase of this catalogue season that granted something. */
async function passOwnedBy(q: Q, userId: string, roadSeason: number): Promise<boolean> {
  const [row] = await db(q)<Array<{ ok: boolean }>>`
    SELECT true AS ok FROM store_purchases p JOIN store_products sp ON sp.id = p.product_id
    WHERE p.user_id = ${userId} AND p.status = 'completed' AND sp.type = 'chest'
      AND sp.metadata @> ${db(q).json({ pass: true, season: roadSeason })}
      AND p.grant_result IS NOT NULL AND p.grant_result->>'duplicateOf' IS NULL AND COALESCE(p.grant_result->>'nothingLeft', 'false') <> 'true'
    LIMIT 1`;
  return Boolean(row);
}

const isEarner = async (q: Q, userId: string): Promise<boolean> => {
  const [user] = await db(q)<Array<{ ok: boolean }>>`
    SELECT NOT (is_guest OR is_ai OR partner_slug IS NOT NULL OR is_deleted OR deleted_at IS NOT NULL OR pending_deletion_at IS NOT NULL) AS ok
    FROM users WHERE id = ${userId} FOR NO KEY UPDATE`;
  return user?.ok === true;
};

/**
 * Read-only: anything owed, a streak milestone without its XP, or a reached level of this season missing a receipt
 * (only then the catch-up locks).
 */
async function roadOwes(userId: string, seasonId: number | null, road: RoadDefinition | null, level: number): Promise<boolean> {
  const expected = road && seasonId !== null ? allRewards(road).filter((r) => r.level <= level).length : 0;
  const [row] = await sql<Array<{ owed: boolean; have: number }>>`
    SELECT EXISTS (SELECT 1 FROM road_reward_receipts WHERE user_id = ${userId} AND granted_at IS NULL)
        OR EXISTS (
          SELECT 1 FROM reward_receipts r
          WHERE r.user_id = ${userId} AND r.kind IN ('streak', 'streak_30') AND r.key LIKE 'wstreak%'
            AND NOT EXISTS (SELECT 1 FROM season_xp_ledger l WHERE l.user_id = r.user_id AND l.source = 'streak' AND l.ref = r.key)) AS owed,
           (SELECT COUNT(*)::int FROM road_reward_receipts WHERE user_id = ${userId} AND season_id = ${seasonId ?? -1}) AS have`;
  return Boolean(row?.owed) || (row?.have ?? 0) < expected;
}

/** Hands over what is owed: streak milestones' XP, the receipts every reached level should have, then their grants (own transaction). */
export async function catchUpRoad(userId: string): Promise<number> {
  return (await sql.begin(async (tx) => {
    if (!(await isEarner(tx, userId))) return 0;
    await creditStreakMilestonesInTx(tx, userId);
    await reconcileReceiptsInTx(tx, userId);
    return grantOwedInTx(tx, userId);
  })) as number;
}

/**
 * GET /season-road/me: catches up first, each in its own transaction (any of the member's Season Passes, of any season,
 * that granted fewer Road items than it covers, under the store's purchase → wallet order; then owed Road rewards under
 * the member's lock), then builds the whole response from one read-only snapshot. `passCatchUp` is the store's (the
 * store imports this module).
 */
export async function roadFor(userId: string, opts: { now?: Date; passCatchUp?: (userId: string) => Promise<unknown> } = {}): Promise<RoadResponse> {
  if (!roadFlagOn()) return { enabled: false };
  if (!(await rewardsReady()) || !isRewardsEnabled() || !(await roadReady())) return { enabled: false };
  const now = opts.now ?? new Date();
  const current = await seasonOf(sql, now);
  const currentRoad = current ? roadForSeason(current.number) : null;
  if (opts.passCatchUp) {
    await opts.passCatchUp(userId).catch((error) => logger.warn({ err: error, userId }, 'Season Pass catch-up failed'));
  }
  const [before] = current
    ? await sql<Array<{ level: number }>>`SELECT level FROM season_road_progress WHERE user_id = ${userId} AND season_id = ${current.id}`
    : [];
  if (await roadOwes(userId, current?.id ?? null, currentRoad, before?.level ?? 1)) {
    await catchUpRoad(userId).catch((error) => logger.warn({ err: error, userId }, 'Road catch-up failed'));
  }
  return (await sql.begin('isolation level repeatable read read only', (tx) => readRoadInTx(tx, userId, now))) as RoadView;
}

type ReceiptView = { level: number; reward_key: string; granted_at: Date | null; detail: Record<string, unknown> };
type GrantView = { id: string; badge_key: string; grade: number };

/** The response, every statement in the caller's one snapshot (sequential: one connection). */
async function readRoadInTx(tx: TransactionSql, userId: string, now: Date): Promise<RoadView> {
  const q = db(tx);
  const season = await seasonOf(tx, now);
  const road = season ? roadForSeason(season.number) : null;
  const [progress] = season
    ? await q<Array<{ xp: number; level: number }>>`SELECT xp, level FROM season_road_progress WHERE user_id = ${userId} AND season_id = ${season.id}`
    : [];
  const xp = progress?.xp ?? 0;
  const level = Math.max(progress?.level ?? 1, levelForXp(xp));
  const view: RoadView = {
    enabled: true, seasonId: season?.id ?? null, roadSeason: road?.season ?? null, xp, level, maxLevel: road?.lastLevel ?? 0,
    levelXp: xpForLevel(level), nextLevelXp: road && level < road.lastLevel ? xpForLevel(level + 1) : null,
    complete: Boolean(road) && level >= road!.lastLevel, passOwned: false, levels: [],
  };
  if (!season || !road) return view;

  const receipts = await q<ReceiptView[]>`
    SELECT level, reward_key, granted_at, detail FROM road_reward_receipts WHERE user_id = ${userId} AND season_id = ${season.id}`;
  const held = await q<Array<{ slug: string }>>`
    SELECT sp.slug FROM user_inventory ui JOIN store_products sp ON sp.id = ui.product_id
    WHERE ui.user_id = ${userId} AND sp.metadata->'earn'->>'source' = 'road' AND sp.metadata->'earn'->>'season' = ${String(road.season)}`;
  const grants: GrantView[] = badgesProjecting()
    ? await q<GrantView[]>`
        SELECT id, badge_key, grade FROM badge_grants
        WHERE user_id = ${userId} AND badge_key IN (${ROAD_TITLE_BADGE}, ${ROAD_BADGE}) AND scope_key = ${`S${season.number}`} AND revoked_at IS NULL`
    : [];
  view.passOwned = await passOwnedBy(tx, userId, road.season);
  if (!view.passOwned && config.SEASON_PASS_PRICE_COINS && isSeason3ItemsEnabled()) {
    const [pass] = await q<Array<{ slug: string }>>`
      SELECT slug FROM store_products WHERE type = 'chest' AND is_active
        AND metadata @> ${q.json({ pass: true, season: road.season })}
        AND NOT EXISTS (SELECT 1 FROM store_chest_claims c WHERE c.user_id = ${userId}
          AND c.chest_id = (metadata->>'chestId') || '_s' || (metadata->>'season'))
        AND EXISTS (SELECT 1 FROM store_products skin WHERE skin.type = 'cosmetic'
          AND skin.metadata->'earn'->>'source' = 'road' AND skin.metadata->'earn'->>'season' = ${String(road.season)}
          AND skin.metadata->>'acquire' = 'earn' AND skin.metadata->>'buyVia' IS NULL
          AND NOT EXISTS (SELECT 1 FROM user_inventory ui WHERE ui.user_id = ${userId} AND ui.product_id = skin.id))
      LIMIT 1`;
    if (pass) view.coinPass = { slug: pass.slug, price: config.SEASON_PASS_PRICE_COINS };
  }
  const receiptOf = new Map(receipts.map((r) => [`${r.level}|${r.reward_key}`, r]));
  const heldSlugs = new Set(held.map((h) => h.slug));
  const grantOf = (key: string) => grants.find((g) => g.badge_key === key) ?? null;
  const itemsOn = isSeason3ItemsEnabled();
  const titlesOn = badgesVisible();

  for (let at = 2; at <= road.lastLevel; at++) {
    const rewards: RoadRewardView[] = road.rewardsAt(at).map((reward) => {
      const receipt = receiptOf.get(`${at}|${reward.key}`);
      const reached = at <= level;
      const base = { key: reward.key, kind: reward.kind, owed: reached && (!receipt || receipt.granted_at === null) };
      switch (reward.kind) {
        case 'skin': {
          const holds = heldSlugs.has(reward.slug);
          const state: RewardState = reached ? 'earned' : holds && view.passOwned ? 'pass' : 'locked';
          return { ...base, state, slug: reward.slug, game: reward.game, slot: reward.slot, itemId: reward.itemId, equip: holds && itemsOn ? equipFor(reward) : null };
        }
        case 'title': {
          const grant = grantOf(ROAD_TITLE_BADGE);
          const ref = grant && grant.grade >= reward.grade ? `grant:${grant.id}` : null;
          return {
            ...base, state: reached ? 'earned' : 'locked', titleId: reward.titleId, grade: reward.grade, ref,
            equip: ref && titlesOn ? { method: 'PUT' as const, path: '/api/v1/profile-items/loadout', body: { title: { id: reward.titleId, ref } } } : null,
          };
        }
        case 'badge': {
          const grant = grantOf(ROAD_BADGE);
          return { ...base, state: reached ? 'earned' : 'locked', grade: reward.grade, ref: grant && grant.grade >= reward.grade ? `grant:${grant.id}` : null };
        }
        case 'coins':
          return { ...base, state: reached ? 'earned' : 'locked', coins: reward.coins };
        case 'helpline':
          return {
            ...base, state: reached ? 'earned' : 'locked', helpline: reward.helpline,
            ...(receipt?.detail?.swapped ? { swapped: true, coins: HELPLINE_FALLBACK_COINS } : {}),
          };
      }
    });
    view.levels.push({ level: at, xp: xpForLevel(at), rewards });
  }
  return view;
}
