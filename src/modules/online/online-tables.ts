import { createHash, randomInt, randomUUID } from 'node:crypto';
import { config } from '../../core/config.js';
import { sql, type TransactionSql } from '../../db/index.js';
import { DEFAULT_RESOLVED_TUNING, loadBotTuning, type ResolvedBotTuning } from '../bots/tuning/tuning-config.service.js';
import { MAX_DAILY_CAP } from '../bots/tuning/tuning.schemas.js';
import { db } from '../rank/rank.db.js';
import { isRoomGameEnabled } from '../room/room.config.js';
import { roomRepo } from '../room/room.repo.js';
import { ROOM_READY_MS, type RoomEffects } from '../room/room.service.js';
import type { RoomResult } from '../room/room.types.js';
import { storeRepo } from '../store/store.repo.js';
import { sameLanguageCountries } from '../synthetic-bots/country-affinity.js';
import { syntheticBotsRepo } from '../synthetic-bots/synthetic-bots.repo.js';
import { ROOM_RESERVATION_HOLDER_PREFIX } from './online-bots.js';
import { lockBucket, type Bucket } from './online-queue.repo.js';
import { SEARCH_OFFLINE_GRACE_MS, TABLE_DAILY_COINS, type OnlineTable } from './online.registry.js';

/**
 * Unranked online tables (Football Treble): seating, the start context and the end (bots released, coins paid).
 *
 * Seating is one transaction under the queue's lock: the searches still waiting are seated together (gone or busy ones
 * drop out), computer players take the empty seats once the oldest search's wait is over, and everything is written at
 * once: the match and its seats (in a shuffled order, so seat order never tells who is a bot), the bots' reservations,
 * the table's row, the searches' `seated`.
 */

/** A roster bot's reservation for a table outlives the longest room match (3 h), so no sweep sees it as expired mid-match. */
const BOT_RESERVATION_MS = 4 * 60 * 60 * 1000;
const BOT_READY_MIN_MS = 1_800;
const BOT_READY_MAX_MS = 4_200;
/** Bots looked at per seat to fill (some are taken by other tables meanwhile: SKIP LOCKED). */
const BOT_CANDIDATES_PER_SEAT = 6;

const RESERVATION_NAMESPACE = 'c4b1e7a2-6f3d-4a58-9e21-5d7b0a9c3f64';

/**
 * A reservation key per bot seat, derived from (match, seat): `lobby_id` is unique and `match_id` too, so a table with
 * several bots keys each one apart (the Auction pattern) and keeps `match_id` empty. Any teardown can recompute it.
 */
export function tableReservationKey(matchId: string, seat: number): string {
  const hash = createHash('sha1').update(Buffer.from(RESERVATION_NAMESPACE.replace(/-/g, ''), 'hex')).update(`room-table:${matchId}:${seat}`).digest();
  const b = Buffer.from(hash.subarray(0, 16));
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = b.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** `botSeed`: a bot's personality seed (absent on tables seated before bots had habits). */
export interface TableSeat { userId: string; kind: 'user' | 'guest' | 'bot'; botSkill: number | null; botSeed?: number | null }

export type TableRefusal =
  /** Nobody of the group is still waiting and free. */
  | { refused: 'search_gone' }
  /** Seats are still empty and nobody is due computer players yet. */
  | { refused: 'waiting' }
  | { refused: 'no_bot' }
  | { refused: 'closed' };

export interface TableSeated {
  effects: RoomEffects;
  /** The searches that sat down (the rest of the group dropped out and wait on, or ended elsewhere). */
  seatedIds: string[];
  /** When the last computer seat shows as ready (ms from seating); null without any. */
  botReadyInMs: number | null;
}

/** A failure that must undo the whole seating (reservations already written included). */
class Undo extends Error {
  constructor(readonly refusal: TableRefusal) { super(refusal.refused); }
}

const shuffle = <T>(list: T[]): T[] => {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
};

const rand = () => randomInt(0, 1_000_000) / 1_000_000;

interface ReservedBot { userId: string; baseSkill: number; consistency: number; seed: number }

/** A table's bots are not the ones its people met at their last few tables of the game (this past week). */
const RECENT_TABLES = 5;
/** Pairing bands, Auction's: ±150 RP, then out to BOT_PAIRING_MAX_RP_GAP; without a placed rank, ±0.08 then ±0.16 of base_skill around the roster's middle. */
const RP_BAND = 150;
const SKILL_BAND = 0.08;
const ROSTER_MIDDLE_SKILL = 0.43;
/** A bot that played within this long is still in its session (the session-preference rung, as in Auction). */
const SESSION_GAP_MIN = 20;

/**
 * Free roster bots for `count` seats, each reserved under its seat key; throws Undo when the roster runs short.
 * Auction's choice, in the seating transaction: near the people's level (their placed ranked RP, else a middling bot),
 * then the soft rules in its order (in session, not met lately, under its daily cap, on duty by its schedule), then the
 * country/language preference; the operator's throttle is hard. Each bot's day count and session are written here too;
 * "met lately" is read from the tables' own seats, so it needs no separate record.
 */
async function reserveBots(tx: TransactionSql, tuning: ResolvedBotTuning, input: { game: string; matchId: string; humans: string[]; count: number; firstSeat: number }): Promise<ReservedBot[]> {
  if (input.count === 0) return [];
  // Opponents from everywhere (owner 2026-12-19): no preference for the player's own country or language.
  const preferences = Array.from({ length: input.count }, () => 'any' as const);
  const [who] = await db(tx)<Array<{ rp: number | null; countries: string[] }>>`
    SELECT (SELECT avg(r.rp)::float8 FROM ranked_profiles r WHERE r.user_id = ANY(${input.humans}::uuid[]) AND r.placement_status = 'placed') AS rp,
      COALESCE((SELECT array_agg(DISTINCT upper(u.country)) FROM users u WHERE u.id = ANY(${input.humans}::uuid[]) AND u.country IS NOT NULL), '{}') AS countries`;
  const targetRp = who?.rp ?? null;
  const home = who?.countries ?? [];
  const sameLanguage = [...new Set(home.flatMap((c) => sameLanguageCountries(c)))];
  const outerBand = targetRp === null ? 2 : config.BOT_PAIRING_MAX_RP_GAP / RP_BAND;
  // As in Auction: the operator's cap is hard only once the roster is actually throttled.
  const throttled = tuning.activityScale < 1 || tuning.maxDailyCap < MAX_DAILY_CAP;
  const candidates = await db(tx)<Array<{ user_id: string; choice: number; base_skill: number; consistency: number; seed: string }>>`
    WITH recent AS (
      SELECT DISTINCT o.user_id FROM unnest(${input.humans}::uuid[]) AS h(user_id)
      CROSS JOIN LATERAL (
        SELECT t.match_id FROM room_seats s JOIN room_online_tables t ON t.match_id = s.match_id
        WHERE s.user_id = h.user_id AND t.game = ${input.game} AND t.created_at > now() - interval '7 days'
        ORDER BY t.created_at DESC LIMIT ${RECENT_TABLES}
      ) m
      JOIN room_seats o ON o.match_id = m.match_id
    ), free AS MATERIALIZED (
      -- The bot's zone once per bot: the function is the costly part over a whole roster.
      SELECT p.user_id, p.base_skill, p.daily_cap, p.matches_today, p.matches_day, p.schedule, upper(u.country) AS country, rp.rp,
        now() AT TIME ZONE synthetic_bot_zone(p.schedule) AS local_now
      FROM synthetic_player_profiles p
      JOIN users u ON u.id = p.user_id
      LEFT JOIN ranked_profiles rp ON rp.user_id = p.user_id
      WHERE p.status = 'active' AND NOT p.selection_frozen AND u.is_ai AND u.ai_kind = 'persistent' AND NOT u.is_deleted AND u.nickname IS NOT NULL
        -- A name that would give the seat away (a test fixture's, a generated id) is never seated: a bot looks like a player.
        AND u.nickname ~ '^[[:alnum:] ._-]{3,18}$'
        AND u.nickname !~* '(bot|test|sweep|qa|capfail|fake|dummy|[0-9]{5,}|-[a-z0-9]{6,}$|^(edit|eq|sel|order|xfer|oq)[-_])'
        AND NOT EXISTS (SELECT 1 FROM synthetic_bot_reservations r WHERE r.bot_user_id = p.user_id)
        AND NOT EXISTS (SELECT 1 FROM room_seats s WHERE s.user_id = p.user_id AND s.active)
        AND NOT (p.user_id = ANY(${input.humans}::uuid[]))
    ), scored AS MATERIALIZED (
      SELECT f.user_id, f.country, d.dist, random() AS luck,
        CASE WHEN NOT w.on_duty THEN 4 WHEN d.today >= f.daily_cap THEN 3 WHEN f.user_id IN (SELECT user_id FROM recent) THEN 2
          WHEN d.last_session < now() - make_interval(mins => ${SESSION_GAP_MIN}) THEN 1 ELSE 0 END AS relaxed
      FROM free f
      CROSS JOIN LATERAL (
        SELECT
          -- The same day rollover as the counter's own (07:00 in the bot's zone).
          CASE WHEN f.matches_day = (f.local_now - interval '7 hours')::date THEN f.matches_today ELSE 0 END AS today,
          extract(hour FROM f.local_now)::numeric AS hour,
          CASE WHEN jsonb_typeof(f.schedule->'startHour') = 'number' AND jsonb_typeof(f.schedule->'endHour') = 'number'
            THEN mod(mod((f.schedule->>'startHour')::numeric, 24) + 24, 24) END AS start_h,
          CASE WHEN jsonb_typeof(f.schedule->'startHour') = 'number' AND jsonb_typeof(f.schedule->'endHour') = 'number'
            THEN mod(mod((f.schedule->>'endHour')::numeric, 24) + 24, 24) END AS end_h,
          CASE WHEN f.schedule->>'last_session_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[ T]' THEN (f.schedule->>'last_session_at')::timestamptz END AS last_session,
          CASE WHEN ${targetRp}::float8 IS NOT NULL THEN abs(COALESCE(f.rp, 1e6) - ${targetRp}::float8) / ${RP_BAND}::float8
            ELSE abs(f.base_skill - ${ROSTER_MIDDLE_SKILL}::float8) / ${SKILL_BAND}::float8 END AS dist
      ) d
      -- Past-midnight windows wrap (17 → 25 is 17:00–00:59); a missing schedule is always on duty.
      CROSS JOIN LATERAL (
        SELECT CASE WHEN d.start_h IS NULL OR d.start_h = d.end_h THEN true
          WHEN d.start_h < d.end_h THEN d.hour >= d.start_h AND d.hour < d.end_h
          ELSE d.hour >= d.start_h OR d.hour < d.end_h END AS on_duty
      ) w
      WHERE NOT ${throttled}::boolean OR d.today < LEAST(floor(f.daily_cap * ${tuning.activityScale}::float8), ${tuning.maxDailyCap}::int)
    )
    SELECT p.user_id, pick.choice::int AS choice, p.base_skill::float8 AS base_skill, p.consistency::float8 AS consistency, p.personality_seed::text AS seed
    FROM unnest(${preferences}::text[]) WITH ORDINALITY AS want(preference, choice)
    CROSS JOIN LATERAL (
      SELECT want.choice, x.user_id, row_number() OVER (
        ORDER BY x.dist > ${outerBand}::float8, x.relaxed,
          CASE WHEN want.preference = 'country' AND x.country = ANY(${home}::text[]) THEN 0
            WHEN want.preference <> 'any' AND x.country = ANY(${sameLanguage}::text[]) THEN 1 ELSE 2 END,
          x.dist > 1,
          -- Within a band anyone will do; past the bands, the nearest first.
          CASE WHEN x.dist <= ${outerBand}::float8 THEN x.luck ELSE x.dist + x.luck END
      ) AS place
      FROM scored x ORDER BY place LIMIT ${BOT_CANDIDATES_PER_SEAT + input.count}
    ) pick
    JOIN synthetic_player_profiles p ON p.user_id = pick.user_id AND p.status = 'active' AND NOT p.selection_frozen
    ORDER BY pick.choice, pick.place
    FOR UPDATE OF p SKIP LOCKED`;
  const taken: ReservedBot[] = [];
  for (const candidate of candidates) {
    if (taken.length === input.count) break;
    // This row is on the list of a seat already filled, or the bot already sits here (a bot can be on several lists).
    if (candidate.choice <= taken.length || taken.some((t) => t.userId === candidate.user_id)) continue;
    const reserved = await db(tx)`
      INSERT INTO synthetic_bot_reservations (bot_user_id, lobby_id, match_id, holder, expires_at)
      VALUES (${candidate.user_id}, ${tableReservationKey(input.matchId, input.firstSeat + taken.length)}, NULL,
        ${`${ROOM_RESERVATION_HOLDER_PREFIX}${input.game}:${process.pid}`}, clock_timestamp() + make_interval(secs => ${BOT_RESERVATION_MS / 1000}))
      ON CONFLICT DO NOTHING`;
    if (reserved.count > 0) {
      await syntheticBotsRepo.bumpMatchesTodayAndSelectedAtTx(tx, candidate.user_id);
      // personality_seed is a bigint: its low 32 bits are plenty to tell habits apart.
      taken.push({ userId: candidate.user_id, baseSkill: candidate.base_skill, consistency: candidate.consistency, seed: Number(candidate.seed) >>> 0 });
    }
  }
  if (taken.length < input.count) throw new Undo({ refused: 'no_bot' });
  return taken;
}

/**
 * Seats one table, or refuses (nothing written). `fill`: the oldest search's wait is over, so empty seats go to bots;
 * otherwise only a full table of people sits down. Content is dealt by the caller, before the transaction.
 */
export async function seatOnlineTable(input: {
  cfg: OnlineTable;
  bucket: Bucket;
  searchIds: string[];
  fill: boolean;
  dealt: { itemIds: string[]; content: unknown };
  engineVersion: number;
}): Promise<TableSeated | TableRefusal> {
  const { cfg, bucket } = input;
  // Read before the transaction: it may go to Redis or the database, never while the queue's lock is held.
  const tuning = input.fill ? await loadBotTuning() : DEFAULT_RESOLVED_TUNING;
  try {
    const outcome = await sql.begin(async (tx): Promise<TableSeated | TableRefusal> => {
      await lockBucket(tx, bucket);
      const rows = await db(tx)<Array<{ id: string; user_id: string; is_guest: boolean; locale: string | null; due: boolean }>>`
        SELECT id, user_id, is_guest, locale, bot_join_at <= clock_timestamp() AS due FROM room_searches
        WHERE id = ANY(${input.searchIds}::uuid[]) AND status = 'searching' AND expires_at > clock_timestamp()
        ORDER BY created_at, id FOR UPDATE`;
      const busy = new Set((await db(tx)<Array<{ user_id: string }>>`
        SELECT user_id FROM room_seats WHERE user_id = ANY(${rows.map((r) => r.user_id)}::uuid[]) AND active`).map((r) => r.user_id));
      const humans = rows.filter((r) => !busy.has(r.user_id)).slice(0, cfg.seats);
      if (humans.length === 0) return { refused: 'search_gone' };
      if (humans.length < cfg.seats) {
        // The caller's `fill` was read before the lock: the oldest search may have gone since, and a person may have
        // joined the bucket meanwhile. Computer players only take seats nobody waiting could take.
        if (!input.fill || !humans[0].due) return { refused: 'waiting' };
        const [other] = await db(tx)<Array<{ id: string }>>`
          SELECT s.id FROM room_searches s
          WHERE s.game = ${bucket.game} AND s.queue = ${bucket.queue} AND s.engine_version = ${bucket.engineVersion} AND s.options_key = ${bucket.optionsKey}
            AND s.status = 'searching' AND s.expires_at > clock_timestamp() AND NOT (s.id = ANY(${input.searchIds}::uuid[]))
            AND s.seen_at > clock_timestamp() - make_interval(secs => ${SEARCH_OFFLINE_GRACE_MS / 1000})
            AND NOT EXISTS (SELECT 1 FROM room_seats rs WHERE rs.user_id = s.user_id AND rs.active)
          LIMIT 1`;
        if (other) return { refused: 'waiting' };
      }
      if (!isRoomGameEnabled(cfg.game)) return { refused: 'closed' };
      const matchId = randomUUID();
      const bots = await reserveBots(tx, tuning, { game: cfg.game, matchId, humans: humans.map((h) => h.user_id), count: cfg.seats - humans.length, firstSeat: humans.length });
      const botIds = bots.map((b) => b.userId);
      const seats: TableSeat[] = shuffle([
        ...humans.map((h): TableSeat => ({ userId: h.user_id, kind: h.is_guest ? 'guest' : 'user', botSkill: null })),
        ...bots.map((b): TableSeat => ({ userId: b.userId, kind: 'bot', botSkill: cfg.bot.skill(b, rand), botSeed: b.seed })),
      ]);
      // A bot's seat speaks the table's language (the people's, when they share one), never one nobody at it picked.
      const langs = [...new Set(humans.map((h) => h.locale))];
      const botLocale = langs.length === 1 && langs[0] ? langs[0] : 'en';
      const created = await roomRepo.insertMatch(tx, {
        id: matchId, game: cfg.game, engineVersion: input.engineVersion, lobbyId: null, readyMs: ROOM_READY_MS,
        itemIds: input.dealt.itemIds, content: input.dealt.content, seats: seats.map((s) => ({ userId: s.userId, isGuest: s.kind === 'guest' })), origin: 'queue',
      });
      // Each computer seat is "ready" a moment after the table forms, at its own time, like people whose screens open.
      let botReadyInMs: number | null = null;
      for (const botId of botIds) {
        const ms = BOT_READY_MIN_MS + randomInt(BOT_READY_MAX_MS - BOT_READY_MIN_MS);
        botReadyInMs = Math.max(botReadyInMs ?? 0, ms);
        await db(tx)`UPDATE room_seats SET ready_at = clock_timestamp() + make_interval(secs => ${ms / 1000}), locale = ${botLocale} WHERE match_id = ${created.id} AND user_id = ${botId}`;
        await roomRepo.markPresent(tx, created.id, botId, 0);
      }
      await db(tx)`
        INSERT INTO room_online_tables (match_id, game, seats, reservation_keys, rewards)
        VALUES (${created.id}, ${cfg.game}, ${db(tx).json(seats as never)},
          ${botIds.map((_, i) => tableReservationKey(matchId, humans.length + i))}::uuid[], ${[...cfg.rewards]}::int[])`;
      const seatedIds = humans.map((h) => h.id);
      await db(tx)`UPDATE room_searches SET status = 'seated', match_id = ${created.id}, updated_at = now() WHERE id = ANY(${seatedIds}::uuid[])`;
      return {
        seatedIds, botReadyInMs,
        effects: {
          matchId: created.id, lobbyId: null, userIds: seats.map((s) => s.userId), status: 'ready',
          timer: { token: created.phase_token, dueAt: created.phase_deadline_at }, finished: false, engineVersion: input.engineVersion,
        },
      };
    }) as TableSeated | TableRefusal;
    if ('effects' in outcome) outcome.effects.startedAtMs = await roomRepo.dbNowMs().catch(() => Date.now());
    return outcome;
  } catch (error) {
    if (error instanceof Undo) return error.refusal;
    throw error;
  }
}

let tablesReady = false;
/**
 * Every room match's start and finish asks for its table, so a server started before the tables' migration must keep
 * running ordinary rooms: `to_regclass` never errors, so asking costs the transaction nothing when they are missing.
 */
async function tablesReadyIn(tx?: TransactionSql): Promise<boolean> {
  if (tablesReady) return true;
  const [row] = await db(tx)<Array<{ ok: boolean }>>`SELECT to_regclass('public.room_online_tables') IS NOT NULL AND to_regclass('public.room_online_payouts') IS NOT NULL AS ok`;
  if (row?.ok === true) tablesReady = true;
  return tablesReady;
}

/** A table's computer seats, their strengths and personality seeds, per admitted seat; null for a match that is not a table. */
export async function tableStartContext(tx: TransactionSql, matchId: string, admitted: ReadonlyArray<{ userId: string }>): Promise<{ bots: boolean[]; botSkill: Array<number | null>; botSeed: Array<number | null> } | null> {
  if (!(await tablesReadyIn(tx))) return null;
  const [row] = await db(tx)<Array<{ seats: TableSeat[] }>>`SELECT seats FROM room_online_tables WHERE match_id = ${matchId}`;
  if (!row) return null;
  const seatOf = new Map(row.seats.map((s) => [s.userId, s]));
  return {
    bots: admitted.map((a) => seatOf.get(a.userId)?.kind === 'bot'),
    botSkill: admitted.map((a) => seatOf.get(a.userId)?.botSkill ?? null),
    botSeed: admitted.map((a) => seatOf.get(a.userId)?.botSeed ?? null),
  };
}

export interface TablePayout { userId: string; place: number; due: number; coins: number }

/**
 * The end of a table, in the transaction that finishes it: its bots are free again, and a completed table pays its
 * places, once (the receipt's key). Paid: signed-in people only (never a guest or a bot), still at the table at the end
 * (not left, not sat out by the board); shared places pay each seat that place's coins. Coins stop for the day once a
 * person has won TABLE_DAILY_COINS at tables (the table that crosses it still pays in full).
 * Returns the standings with each seat's coins (0 for the unpaid), or the result unchanged for any other match.
 */
export async function finishOnlineTable(tx: TransactionSql, matchId: string, status: 'completed' | 'cancelled', result: RoomResult, forfeited: readonly boolean[] | null, rewarded = true): Promise<RoomResult> {
  if (!(await tablesReadyIn(tx))) return result;
  const [row] = await db(tx)<Array<{ seats: TableSeat[]; reservation_keys: string[]; rewards: number[] }>>`
    SELECT seats, reservation_keys, rewards FROM room_online_tables WHERE match_id = ${matchId} FOR UPDATE`;
  if (!row) return result;
  if (row.reservation_keys.length > 0) await db(tx)`DELETE FROM synthetic_bot_reservations WHERE lobby_id = ANY(${row.reservation_keys}::uuid[])`;
  if (status !== 'completed') return result;
  if (!rewarded) return { ...result, standings: result.standings.map((s) => ({ ...s, coins: 0 })) };
  const kindOf = new Map(row.seats.map((s) => [s.userId, s.kind]));
  const paid = new Map<string, number>();
  // By user id, not by place: two tables that share players then lock them in the same order and cannot deadlock.
  const byUser = [...result.standings].sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0));
  for (const s of byUser) {
    const due = row.rewards[s.place - 1] ?? 0;
    if (due <= 0 || kindOf.get(s.userId) !== 'user' || s.withdrawn || forfeited?.[s.seat]) continue;
    // One table payout at a time per person: the day's total is read and written under this lock.
    await db(tx)`SELECT pg_advisory_xact_lock(hashtext(${`room_online_coins:${s.userId}`}))`;
    // One instant for both the day's window and the receipt's time: a finish crossing midnight counts on the day it is paid.
    const [day] = await db(tx)<Array<{ coins: number; at: Date }>>`
      WITH t AS (SELECT clock_timestamp() AS at)
      SELECT t.at, (SELECT COALESCE(sum(p.coins), 0)::int FROM room_online_payouts p
        WHERE p.user_id = ${s.userId} AND p.created_at >= date_trunc('day', t.at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS coins
      FROM t`;
    const coins = (day?.coins ?? 0) >= TABLE_DAILY_COINS ? 0 : due;
    const inserted = await db(tx)`
      INSERT INTO room_online_payouts (match_id, user_id, place, coins, due, created_at) VALUES (${matchId}, ${s.userId}, ${s.place}, ${coins}, ${due}, ${day.at})
      ON CONFLICT DO NOTHING`;
    if (inserted.count > 0) {
      if (coins > 0) await storeRepo.addCoinsInTx(tx, s.userId, coins);
      paid.set(s.userId, coins);
    } else {
      const [receipt] = await db(tx)<Array<{ coins: number }>>`SELECT coins FROM room_online_payouts WHERE match_id = ${matchId} AND user_id = ${s.userId}`;
      paid.set(s.userId, receipt?.coins ?? 0);
    }
  }
  return { ...result, standings: result.standings.map((s) => ({ ...s, coins: paid.get(s.userId) ?? 0 })) };
}

/** Only a table's bot bookings, for when its finish failed (otherwise they would be held until they expire, 4 h). */
export async function releaseTableBots(tx: TransactionSql, matchId: string): Promise<void> {
  if (!(await tablesReadyIn(tx))) return;
  await db(tx)`
    DELETE FROM synthetic_bot_reservations
    WHERE lobby_id = ANY((SELECT reservation_keys FROM room_online_tables WHERE match_id = ${matchId})::uuid[])`;
}

/** How far back a table that was never paid is looked for. */
const UNPAID_DAYS = 3;
export type UnpaidCursor = { endedAt: Date; id: string } | null;

/**
 * Completed tables whose finish failed: a finish that ran writes every seat's coins into the standings (0 for the
 * unpaid), so standings without them were never paid. Oldest first after the cursor, which the caller keeps.
 */
export async function unpaidTables(limit: number, after: UnpaidCursor = null): Promise<Array<{ id: string; ended_at: Date }>> {
  if (!(await tablesReadyIn())) return [];
  return sql<Array<{ id: string; ended_at: Date }>>`
    SELECT m.id, m.ended_at FROM room_matches m JOIN room_online_tables t ON t.match_id = m.id
    WHERE m.ended_at > now() - make_interval(days => ${UNPAID_DAYS}) AND m.status = 'completed'
      AND m.result->'standings'->0 IS NOT NULL AND m.result->'standings'->0->'coins' IS NULL
      AND (${after === null} OR (date_trunc('milliseconds', m.ended_at), m.id) > (${after?.endedAt ?? new Date(0)}::timestamptz, ${after?.id ?? '00000000-0000-0000-0000-000000000000'}::uuid))
    ORDER BY date_trunc('milliseconds', m.ended_at), m.id
    LIMIT ${limit}`;
}

/** Whether a reservation key belongs to a table that is still live (the reservation sweeper's question). */
export async function tableReservationLive(lobbyId: string): Promise<boolean> {
  const [row] = await sql<Array<{ live: boolean }>>`
    SELECT EXISTS (
      SELECT 1 FROM room_online_tables t JOIN room_matches m ON m.id = t.match_id
      WHERE t.reservation_keys @> ARRAY[${lobbyId}::uuid] AND m.status IN ('ready', 'active')
    ) AS live`;
  return row?.live === true;
}
