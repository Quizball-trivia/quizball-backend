import { createHash, randomInt, randomUUID } from 'node:crypto';
import { sql, type TransactionSql } from '../../db/index.js';
import { db } from '../rank/rank.db.js';
import { isRoomGameEnabled } from '../room/room.config.js';
import { roomRepo } from '../room/room.repo.js';
import { ROOM_READY_MS, type RoomEffects } from '../room/room.service.js';
import type { RoomResult } from '../room/room.types.js';
import { storeRepo } from '../store/store.repo.js';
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

export interface TableSeat { userId: string; kind: 'user' | 'guest' | 'bot'; botSkill: number | null }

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

/** Free roster bots for `count` seats, each reserved under its seat key; throws Undo when the roster runs short. */
async function reserveBots(tx: TransactionSql, input: { game: string; matchId: string; humans: string[]; count: number; firstSeat: number }): Promise<string[]> {
  if (input.count === 0) return [];
  const candidates = await db(tx)<Array<{ user_id: string }>>`
    SELECT p.user_id
    FROM synthetic_player_profiles p
    JOIN users u ON u.id = p.user_id
    WHERE p.status = 'active' AND NOT p.selection_frozen AND u.is_ai AND u.ai_kind = 'persistent' AND NOT u.is_deleted AND u.nickname IS NOT NULL
      -- A name that would give the seat away (a test fixture's, a generated id) is never seated: a bot looks like a player.
      AND u.nickname ~ '^[[:alnum:] ._-]{3,18}$'
      AND u.nickname !~* '(bot|test|sweep|qa|capfail|fake|dummy|[0-9]{5,}|-[a-z0-9]{6,}$|^(edit|eq|sel|order|xfer|oq)[-_])'
      AND NOT EXISTS (SELECT 1 FROM synthetic_bot_reservations r WHERE r.bot_user_id = p.user_id)
      AND NOT EXISTS (SELECT 1 FROM room_seats s WHERE s.user_id = p.user_id AND s.active)
      AND NOT (p.user_id = ANY(${input.humans}::uuid[]))
    ORDER BY random()
    LIMIT ${input.count * BOT_CANDIDATES_PER_SEAT} FOR UPDATE OF p SKIP LOCKED`;
  const taken: string[] = [];
  for (const candidate of candidates) {
    if (taken.length === input.count) break;
    const reserved = await db(tx)`
      INSERT INTO synthetic_bot_reservations (bot_user_id, lobby_id, match_id, holder, expires_at)
      VALUES (${candidate.user_id}, ${tableReservationKey(input.matchId, input.firstSeat + taken.length)}, NULL,
        ${`${ROOM_RESERVATION_HOLDER_PREFIX}${input.game}:${process.pid}`}, clock_timestamp() + make_interval(secs => ${BOT_RESERVATION_MS / 1000}))
      ON CONFLICT DO NOTHING`;
    if (reserved.count > 0) {
      await db(tx)`UPDATE synthetic_player_profiles SET last_selected_at = now(), updated_at = now() WHERE user_id = ${candidate.user_id}`;
      taken.push(candidate.user_id);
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
  try {
    const outcome = await sql.begin(async (tx): Promise<TableSeated | TableRefusal> => {
      await lockBucket(tx, bucket);
      const rows = await db(tx)<Array<{ id: string; user_id: string; is_guest: boolean; due: boolean }>>`
        SELECT id, user_id, is_guest, bot_join_at <= clock_timestamp() AS due FROM room_searches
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
      const botIds = await reserveBots(tx, { game: cfg.game, matchId, humans: humans.map((h) => h.user_id), count: cfg.seats - humans.length, firstSeat: humans.length });
      const seats: TableSeat[] = shuffle([
        ...humans.map((h): TableSeat => ({ userId: h.user_id, kind: h.is_guest ? 'guest' : 'user', botSkill: null })),
        ...botIds.map((id): TableSeat => ({ userId: id, kind: 'bot', botSkill: cfg.bot.skill(rand) })),
      ]);
      const created = await roomRepo.insertMatch(tx, {
        id: matchId, game: cfg.game, engineVersion: input.engineVersion, lobbyId: null, readyMs: ROOM_READY_MS,
        itemIds: input.dealt.itemIds, content: input.dealt.content, seats: seats.map((s) => ({ userId: s.userId, isGuest: s.kind === 'guest' })), origin: 'queue',
      });
      // Each computer seat is "ready" a moment after the table forms, at its own time, like people whose screens open.
      let botReadyInMs: number | null = null;
      for (const botId of botIds) {
        const ms = BOT_READY_MIN_MS + randomInt(BOT_READY_MAX_MS - BOT_READY_MIN_MS);
        botReadyInMs = Math.max(botReadyInMs ?? 0, ms);
        await db(tx)`UPDATE room_seats SET ready_at = clock_timestamp() + make_interval(secs => ${ms / 1000}), locale = 'en' WHERE match_id = ${created.id} AND user_id = ${botId}`;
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
async function tablesReadyIn(tx: TransactionSql): Promise<boolean> {
  if (tablesReady) return true;
  const [row] = await db(tx)<Array<{ ok: boolean }>>`SELECT to_regclass('public.room_online_tables') IS NOT NULL AND to_regclass('public.room_online_payouts') IS NOT NULL AS ok`;
  if (row?.ok === true) tablesReady = true;
  return tablesReady;
}

/** A table's computer seats and their strengths, per admitted seat; null for a match that is not a table. */
export async function tableStartContext(tx: TransactionSql, matchId: string, admitted: ReadonlyArray<{ userId: string }>): Promise<{ bots: boolean[]; botSkill: Array<number | null> } | null> {
  if (!(await tablesReadyIn(tx))) return null;
  const [row] = await db(tx)<Array<{ seats: TableSeat[] }>>`SELECT seats FROM room_online_tables WHERE match_id = ${matchId}`;
  if (!row) return null;
  const seatOf = new Map(row.seats.map((s) => [s.userId, s]));
  return {
    bots: admitted.map((a) => seatOf.get(a.userId)?.kind === 'bot'),
    botSkill: admitted.map((a) => seatOf.get(a.userId)?.botSkill ?? null),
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
  for (const s of result.standings) {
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

/** Whether a reservation key belongs to a table that is still live (the reservation sweeper's question). */
export async function tableReservationLive(lobbyId: string): Promise<boolean> {
  const [row] = await sql<Array<{ live: boolean }>>`
    SELECT EXISTS (
      SELECT 1 FROM room_online_tables t JOIN room_matches m ON m.id = t.match_id
      WHERE t.reservation_keys @> ARRAY[${lobbyId}::uuid] AND m.status IN ('ready', 'active')
    ) AS live`;
  return row?.live === true;
}
