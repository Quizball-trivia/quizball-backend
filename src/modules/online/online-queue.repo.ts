import { sql, type TransactionSql } from '../../db/index.js';
import { db } from '../rank/rank.db.js';

export interface RoomSearchRow {
  id: string;
  user_id: string;
  game: string;
  engine_version: number;
  options_key: string;
  queue: string;
  is_guest: boolean;
  locale: string | null;
  /** A hash of the address bucket the search came from (a review signal when two seats share it; never a rule). */
  ip_hash: string | null;
  status: 'searching' | 'seated' | 'cancelled' | 'expired';
  reason: string | null;
  failures: number;
  match_id: string | null;
  created_at: Date;
  seen_at: Date;
  human_only_until: Date;
  bot_join_at: Date;
  expires_at: Date;
}

export interface Bucket { game: string; queue: string; engineVersion: number; optionsKey: string }

const COLUMNS = 'id, user_id, game, engine_version, options_key, queue, is_guest, locale, ip_hash, status, reason, failures, match_id, created_at, seen_at, human_only_until, bot_join_at, expires_at';

/**
 * Serialises a queue's starts and seatings (a transaction-scoped advisory lock): a search that starts while a table is
 * being seated either is seen by that seating or starts after it, so a bot never takes a seat a waiting person could.
 */
export const lockBucket = async (tx: TransactionSql, bucket: Pick<Bucket, 'game' | 'queue'>): Promise<void> => {
  await db(tx)`SELECT pg_advisory_xact_lock(hashtext(${`room_queue:${bucket.game}:${bucket.queue}`}))`;
};

/** The online queue's rows (one per search). Time is always the database's. */
export const onlineQueueRepo = {
  async dbNow(): Promise<Date> {
    const [row] = await sql<Array<{ now: Date }>>`SELECT clock_timestamp() AS now`;
    return row.now;
  },

  async openSearch(userId: string): Promise<RoomSearchRow | null> {
    const [row] = await sql<RoomSearchRow[]>`SELECT ${sql.unsafe(COLUMNS)} FROM room_searches WHERE user_id = ${userId} AND status = 'searching'`;
    return row ?? null;
  },

  async byId(id: string): Promise<RoomSearchRow | null> {
    const [row] = await sql<RoomSearchRow[]>`SELECT ${sql.unsafe(COLUMNS)} FROM room_searches WHERE id = ${id}`;
    return row ?? null;
  },

  /**
   * A new search, under the queue's lock; null when the id is taken or the player already has an open search. The
   * human-only window and the bot's arrival are fixed here, once.
   */
  async insert(data: { id: string; userId: string; bucket: Bucket; isGuest: boolean; locale: string | null; ipHash?: string | null; humanOnlyMs: number; botJoinMs: number; ttlMs: number }): Promise<RoomSearchRow | null> {
    return sql.begin(async (tx) => {
      await lockBucket(tx, data.bucket);
      const [row] = await db(tx)<RoomSearchRow[]>`
        INSERT INTO room_searches (id, user_id, game, engine_version, options_key, queue, is_guest, locale, ip_hash, human_only_until, bot_join_at, expires_at)
        SELECT ${data.id}, ${data.userId}, ${data.bucket.game}, ${data.bucket.engineVersion}, ${data.bucket.optionsKey}, ${data.bucket.queue}, ${data.isGuest}, ${data.locale}, ${data.ipHash ?? null},
          t.now + make_interval(secs => ${data.humanOnlyMs / 1000}),
          t.now + make_interval(secs => ${(data.humanOnlyMs + data.botJoinMs) / 1000}),
          t.now + make_interval(secs => ${Math.max(data.ttlMs, data.humanOnlyMs + data.botJoinMs + 1_000) / 1000})
        FROM (SELECT clock_timestamp() AS now) t
        ON CONFLICT DO NOTHING
        RETURNING ${sql.unsafe(COLUMNS)}`;
      return row ?? null;
    }) as Promise<RoomSearchRow | null>;
  },

  /** Cancels the player's search (one id, or whichever is open). The row lock decides against a seating in flight. */
  async cancel(userId: string, id: string | null, reason = 'cancelled'): Promise<number> {
    const result = id
      ? await sql`UPDATE room_searches SET status = 'cancelled', reason = ${reason}, updated_at = now() WHERE user_id = ${userId} AND id = ${id} AND status = 'searching'`
      : await sql`UPDATE room_searches SET status = 'cancelled', reason = ${reason}, updated_at = now() WHERE user_id = ${userId} AND status = 'searching'`;
    return result.count;
  },

  /** The open searches of one bucket, oldest first, with the database clock. */
  async bucket(b: Bucket, limit = 200): Promise<{ rows: RoomSearchRow[]; now: Date }> {
    const rows = await sql<Array<RoomSearchRow & { now: Date }>>`
      SELECT ${sql.unsafe(COLUMNS)}, clock_timestamp() AS now FROM room_searches
      WHERE game = ${b.game} AND queue = ${b.queue} AND engine_version = ${b.engineVersion} AND options_key = ${b.optionsKey} AND status = 'searching'
      ORDER BY created_at, id LIMIT ${limit}`;
    return { rows, now: rows[0]?.now ?? (await this.dbNow()) };
  },

  async busyBuckets(): Promise<Bucket[]> {
    const rows = await sql<Array<{ game: string; queue: string; engine_version: number; options_key: string }>>`
      SELECT DISTINCT game, queue, engine_version, options_key FROM room_searches WHERE status = 'searching'`;
    return rows.map((r) => ({ game: r.game, queue: r.queue, engineVersion: r.engine_version, optionsKey: r.options_key }));
  },

  async touch(ids: string[]): Promise<void> {
    if (ids.length > 0) await sql`UPDATE room_searches SET seen_at = clock_timestamp() WHERE id = ANY(${ids}::uuid[]) AND status = 'searching'`;
  },

  async expire(ids: string[], reason: string): Promise<Array<{ id: string; user_id: string }>> {
    if (ids.length === 0) return [];
    return sql<Array<{ id: string; user_id: string }>>`
      UPDATE room_searches SET status = 'expired', reason = ${reason}, updated_at = now() WHERE id = ANY(${ids}::uuid[]) AND status = 'searching' RETURNING id, user_id`;
  },

  /** Open searches long past their time limit, of any queue (the safety net when a queue has no worker left). */
  async expireOverdue(): Promise<Array<{ id: string; user_id: string; game: string }>> {
    return sql<Array<{ id: string; user_id: string; game: string }>>`
      UPDATE room_searches SET status = 'expired', reason = 'no_opponent', updated_at = now()
      WHERE status = 'searching' AND expires_at < clock_timestamp() - interval '30 seconds' RETURNING id, user_id, game`;
  },

  /** Whether this search is still open (the session guard checks its Redis hint against this). */
  async isOpen(id: string): Promise<boolean> {
    const [row] = await sql<Array<{ open: boolean }>>`SELECT EXISTS (SELECT 1 FROM room_searches WHERE id = ${id}::uuid AND status = 'searching' AND expires_at > clock_timestamp() - interval '30 seconds') AS open`;
    return row?.open === true;
  },

  /** A bot could not be found: the search waits a little longer for one (people can still take the seat meanwhile). */
  async deferBot(id: string, ms: number): Promise<void> {
    await sql`UPDATE room_searches SET bot_join_at = LEAST(clock_timestamp() + make_interval(secs => ${ms / 1000}), expires_at), updated_at = now() WHERE id = ${id} AND status = 'searching'`;
  },

  /** A table that could not form: counted per search; three strikes and the search ends (it cannot block the queue). */
  async strike(ids: string[]): Promise<Array<{ id: string; user_id: string; status: string }>> {
    if (ids.length === 0) return [];
    return sql<Array<{ id: string; user_id: string; status: string }>>`
      UPDATE room_searches SET failures = failures + 1, status = CASE WHEN failures + 1 >= 3 THEN 'expired' ELSE status END,
        reason = CASE WHEN failures + 1 >= 3 THEN 'unavailable' ELSE reason END, updated_at = now()
      WHERE id = ANY(${ids}::uuid[]) AND status = 'searching' RETURNING id, user_id, status`;
  },

  /** The user's newest seated search whose match is still live (a reload during the found moment, or mid-match). */
  async liveSeated(userId: string): Promise<RoomSearchRow | null> {
    const [row] = await sql<RoomSearchRow[]>`
      SELECT ${sql.unsafe(COLUMNS.split(', ').map((c) => `s.${c}`).join(', '))} FROM room_searches s
      JOIN room_matches m ON m.id = s.match_id AND m.status IN ('ready', 'active')
      JOIN room_seats rs ON rs.match_id = m.id AND rs.user_id = s.user_id AND rs.active
      WHERE s.user_id = ${userId} AND s.status = 'seated' ORDER BY s.updated_at DESC LIMIT 1`;
    return row ?? null;
  },

  /** The other seat of a queue match, as the found moment shows it. Never says what kind of player it is. */
  async opponentOf(matchId: string, userId: string): Promise<{ userId: string; username: string; avatarUrl: string | null; avatarCustomization: unknown; country: string | null; isGuest: boolean } | null> {
    const [row] = await sql<Array<{ user_id: string; nickname: string | null; avatar_url: string | null; avatar_customization: unknown; country: string | null; is_guest: boolean }>>`
      SELECT s.user_id, u.nickname, u.avatar_url, u.avatar_customization, u.country, s.is_guest FROM room_seats s JOIN users u ON u.id = s.user_id
      WHERE s.match_id = ${matchId} AND s.user_id <> ${userId} ORDER BY s.slot LIMIT 1`;
    return row ? { userId: row.user_id, username: row.nickname ?? 'Player', avatarUrl: row.avatar_url, avatarCustomization: row.avatar_customization ?? null, country: row.country, isGuest: row.is_guest } : null;
  },

  /** Every other seat of a queue match, in seat order, as the found moment shows them. Never says what kind of player. */
  async opponentsOf(matchId: string, userId: string): Promise<Array<{ userId: string; username: string; avatarUrl: string | null; avatarCustomization: unknown; country: string | null; isGuest: boolean }>> {
    const rows = await sql<Array<{ user_id: string; nickname: string | null; avatar_url: string | null; avatar_customization: unknown; country: string | null; is_guest: boolean }>>`
      SELECT s.user_id, u.nickname, u.avatar_url, u.avatar_customization, u.country, s.is_guest FROM room_seats s JOIN users u ON u.id = s.user_id
      WHERE s.match_id = ${matchId} AND s.user_id <> ${userId} ORDER BY s.slot`;
    return rows.map((row) => ({ userId: row.user_id, username: row.nickname ?? 'Player', avatarUrl: row.avatar_url, avatarCustomization: row.avatar_customization ?? null, country: row.country, isGuest: row.is_guest }));
  },

  async purge(days: number): Promise<number> {
    const result = await sql`DELETE FROM room_searches WHERE status <> 'searching' AND updated_at < now() - make_interval(days => ${days})`;
    return result.count;
  },
};
