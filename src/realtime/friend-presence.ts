import { logger } from '../core/logger.js';
import { sql, withStatementTimeout } from '../db/index.js';
import { lobbyCapacityForGameMode } from '../modules/lobbies/lobby-capacity.js';
import type { FriendActivity } from './friend-chat.types.js';
import { declares, declaresRoomOptions } from './client-games.js';
import { getRedisClient } from './redis.js';
import type { QuizballSocket } from './socket-server.js';
import type { LobbyGameMode } from './socket.types.js';

type Stage = NonNullable<FriendActivity['stage']>;
type Mode = NonNullable<FriendActivity['mode']>;

/** Everyone with a live socket: members and guests, never partner players. */
export const ONLINE_USERS_KEY = 'presence:online_users';
/** Last seen is kept a month; older than that a friend is just "offline". */
const SEEN_TTL_S = 30 * 24 * 3600;
/** A tab repeats its idle state every 4 minutes; a report older than this is from a tab that stopped saying. */
export const IDLE_REPORT_FRESH_MS = 10 * 60_000;
const IDLE_KEY_TTL_MS = 15 * 60_000;

export const seenKey = (userId: string) => 'presence:seen:' + userId;
const idleKeys = (userId: string) => [`presence:idle:{${userId}}`, `presence:idleflag:{${userId}}`];

/** Last seen is written only for members: guests and partner players are never in a friends list. */
export async function recordLastSeen(userId: string): Promise<void> {
  const redis = getRedisClient();
  if (!redis?.isReady) return;
  await redis.set(seenKey(userId), String(Date.now()), { EX: SEEN_TTL_S });
}

// One field per tab ("0|1:reportedAt"); stale tabs are pruned on every write, and the flag key says "every tab that
// still reports is idle", so reading a whole friends list is one MGET.
const IDLE_SCRIPT = `
if ARGV[2] == '' then redis.call('HDEL', KEYS[1], ARGV[1]) else redis.call('HSET', KEYS[1], ARGV[1], ARGV[2] .. ':' .. ARGV[3]) end
local now, fresh_ms = tonumber(ARGV[3]), tonumber(ARGV[4])
local all = redis.call('HGETALL', KEYS[1])
local fresh, idle, newest = 0, 0, 0
for i = 1, #all, 2 do
  local value = all[i + 1]
  local at = tonumber(string.sub(value, 3)) or 0
  if now - at >= fresh_ms then redis.call('HDEL', KEYS[1], all[i])
  else
    fresh = fresh + 1
    if at > newest then newest = at end
    if string.sub(value, 1, 1) == '1' then idle = idle + 1 end
  end
end
if fresh > 0 then redis.call('PEXPIRE', KEYS[1], ARGV[5]) end
-- The flag lasts only as long as the newest report stays fresh, so a closed tab never extends it.
if fresh > 0 and fresh == idle then redis.call('SET', KEYS[2], '1', 'PX', newest + fresh_ms - now) else redis.call('DEL', KEYS[2]) end
return idle
`;

async function writeIdle(userId: string, socketId: string, value: '' | '0' | '1'): Promise<void> {
  const redis = getRedisClient();
  if (!redis?.isReady) return;
  await redis.eval(IDLE_SCRIPT, {
    keys: idleKeys(userId),
    arguments: [socketId, value, String(Date.now()), String(IDLE_REPORT_FRESH_MS), String(IDLE_KEY_TTL_MS)],
  });
}

export const recordIdle = (userId: string, socketId: string, idle: boolean) => writeIdle(userId, socketId, idle ? '1' : '0');
export const forgetIdle = (userId: string, socketId: string) => writeIdle(userId, socketId, '');

type Row = {
  user_id: string;
  stage: Stage;
  mode: Mode;
  game: string | null;
  game_mode: LobbyGameMode | null;
  room_game: string | null;
  room_options: unknown;
  invite_code: string | null;
  occupied: number | null;
};

const queueTablesExist = (db: typeof sql) =>
  db`to_regclass('public.room_searches') IS NOT NULL AND to_regclass('public.room_online_tables') IS NOT NULL`;

let queueTables: Promise<boolean> | null = null;
let queueTablesCheckedAt = 0;
/** The Season 3 online-queue tables; a database without them still answers from matches and rooms. */
function hasQueueTables(): Promise<boolean> {
  if (!queueTables || Date.now() - queueTablesCheckedAt > 60_000) {
    queueTablesCheckedAt = Date.now();
    const check = sql<Array<{ ok: boolean }>>`
      SELECT ${queueTablesExist(sql)} AS ok`
      .then(([row]) => row?.ok === true)
      .catch(() => false);
    queueTables = check;
    void check.then((ok) => {
      if (ok) queueTablesCheckedAt = Infinity;
    });
  }
  return queueTables;
}

/**
 * What each online friend is doing, from Postgres: a live match (quiz, Tic Tac Toe, every room game incl. the
 * lobby-less online tables), an open room-queue search, or a seat in a room. Lower priority wins; then the
 * most recently changed lobby.
 */
async function queryDatabase(ids: string[], queue: boolean, db: typeof sql = sql): Promise<Row[]> {
  const users = db.array(ids);
  return db<Row[]>`
    WITH busy AS (
      SELECT mp.user_id, 'playing' AS stage, 0 AS priority,
        CASE WHEN m.mode = 'ranked' OR g.origin = 'random' THEN 'ranked' ELSE 'friends' END AS mode,
        COALESCE(l.room_game, l.duel_game, l.game_mode, m.game_variant) AS game, l.id AS lobby_id
      FROM matches m
      JOIN match_players mp ON mp.match_id = m.id AND mp.user_id = ANY(${users}::uuid[])
      LEFT JOIN football_grid_matches g ON g.match_id = m.id
      LEFT JOIN lobbies l ON l.id = m.lobby_id
      WHERE m.status = 'active'
        -- A Party Quiz player who dropped out stays in match_players until the match ends.
        AND NOT (m.state_payload->>'variant' = 'friendly_party_quiz'
          AND COALESCE(m.state_payload->'droppedUserIds', '[]'::jsonb) ? mp.user_id::text)
      UNION ALL
      SELECT rs.user_id, 'playing', 0,
        CASE WHEN l.mode = 'friendly' THEN 'friends'
          ${queue ? db`WHEN rm.lobby_id IS NULL AND EXISTS (SELECT 1 FROM room_online_tables ot WHERE ot.match_id = rm.id) THEN 'online'` : db``}
          ELSE 'ranked' END,
        rm.game, rm.lobby_id
      FROM room_seats rs
      JOIN room_matches rm ON rm.id = rs.match_id AND rm.status IN ('ready', 'active')
      LEFT JOIN lobbies l ON l.id = rm.lobby_id
      WHERE rs.user_id = ANY(${users}::uuid[]) AND rs.active
      ${queue ? db`
      UNION ALL
      SELECT s.user_id, 'searching', 2, CASE WHEN s.queue = 'table' THEN 'online' ELSE 'ranked' END, s.game, NULL
      FROM room_searches s
      WHERE s.user_id = ANY(${users}::uuid[]) AND s.status = 'searching'
        AND s.expires_at > clock_timestamp() - interval '30 seconds'` : db``}
      UNION ALL
      -- A waiting ranked lobby is the hand-off into a ranked match. A friend sitting out a running room game
      -- (no live seat) is still in the lobby, not playing.
      SELECT lm.user_id,
        CASE WHEN l.mode = 'ranked' OR (l.status = 'active' AND l.game_mode <> 'room_game') THEN 'playing' ELSE 'lobby' END,
        CASE WHEN l.mode = 'ranked' OR (l.status = 'active' AND l.game_mode <> 'room_game') THEN 1 ELSE 3 END,
        CASE WHEN l.mode = 'ranked' THEN 'ranked' ELSE 'friends' END,
        COALESCE(l.room_game, l.duel_game, l.game_mode), l.id
      FROM lobby_members lm JOIN lobbies l ON l.id = lm.lobby_id
      WHERE lm.user_id = ANY(${users}::uuid[]) AND l.status IN ('waiting', 'active')
    )
    SELECT DISTINCT ON (b.user_id) b.user_id, b.stage, b.mode, b.game, l.game_mode, l.room_game, l.room_options,
      CASE WHEN b.stage = 'lobby' AND l.status = 'waiting' AND l.is_public AND l.mode = 'friendly'
        AND l.host_user_id = b.user_id THEN l.invite_code END AS invite_code,
      CASE WHEN b.stage = 'lobby' THEN (SELECT count(*)::int FROM lobby_members x WHERE x.lobby_id = l.id) END AS occupied
    FROM busy b LEFT JOIN lobbies l ON l.id = b.lobby_id
    ORDER BY b.user_id, b.priority, l.updated_at DESC NULLS LAST, l.id
  `;
}

// The user maps have no TTL, so a search counts only while its own record says it is still open.
const QUEUES: Array<{ map: string; search: string; game: string; mode: Mode; open: string[] | null }> = [
  { map: 'ranked:mm:user', search: 'ranked:mm:search:', game: 'ranked_sim', mode: 'ranked', open: ['queued'] },
  { map: 'auction:mm:user', search: 'auction:mm:search:', game: 'auction', mode: 'online', open: ['queued', 'claimed'] },
  { map: 'football_grid:mm:user', search: 'football_grid:mm:search:', game: 'football_grid', mode: 'ranked', open: null },
  { map: 'zone_match:mm:user', search: 'zone_match:mm:search:', game: 'zone_match', mode: 'ranked', open: null },
];
const AUCTIONS = [
  { user: (id: string) => `auction:user:${id}:match`, active: 'auction:matches:active' },
  { user: (id: string) => `auction2:user:${id}:match`, active: 'auction2:matches:active' },
];

/** The Redis-only states: a search in the ranked / Auction / Tic Tac Toe / Zone queue, or a queue Auction match. */
async function fromRedis(ids: string[]): Promise<Map<string, { stage: Stage; mode: Mode; game: string }>> {
  const found = new Map<string, { stage: Stage; mode: Mode; game: string }>();
  const redis = getRedisClient();
  if (!ids.length || !redis?.isReady) return found;
  const [searches, matches] = await Promise.all([
    Promise.all(QUEUES.map((queue) => redis.hmGet(queue.map, ids))),
    Promise.all(AUCTIONS.map((auction) => redis.mGet(ids.map(auction.user)))),
  ]);
  const checks: Array<Promise<void>> = [];
  ids.forEach((id, i) => {
    QUEUES.forEach((queue, q) => {
      const searchId = searches[q][i];
      if (!searchId) return;
      const open = queue.open
        ? redis.hGet(queue.search + searchId, 'status').then((status) => queue.open!.includes(status ?? ''))
        : redis.exists(queue.search + searchId).then((count) => count > 0);
      checks.push(open.then((live) => {
        if (live && !found.has(id)) found.set(id, { stage: 'searching', mode: queue.mode, game: queue.game });
      }));
    });
    AUCTIONS.forEach((auction, a) => {
      const matchId = matches[a][i];
      if (!matchId) return;
      checks.push(redis.sIsMember(auction.active, matchId).then((live) => {
        if (Number(live) === 1) found.set(id, { stage: 'playing', mode: 'online', game: 'auction' });
      }));
    });
  });
  await Promise.all(checks);
  return found;
}

/** A presence lookup that fails leaves friends plain "online"; it never takes the friends list down. */
function softly<T>(what: string, work: Promise<T>, fallback: T): Promise<T> {
  return work.catch((err) => {
    if ((err as { code?: string })?.code === '42P01') queueTables = null;
    logger.warn({ err }, `Friend presence ${what} failed`);
    return fallback;
  });
}

export async function friendActivities(ids: string[], socket: QuizballSocket): Promise<Map<string, FriendActivity>> {
  const result = new Map<string, FriendActivity>();
  if (!ids.length) return result;
  for (const row of await softly('database', hasQueueTables().then((queue) => queryDatabase(ids, queue)), [])) {
    const base = { friendId: row.user_id, stage: row.stage, mode: row.mode, ...(row.game ? { game: row.game } : {}) };
    if (row.stage === 'playing') {
      result.set(row.user_id, { ...base, status: 'playing' });
      continue;
    }
    if (row.stage === 'searching') {
      result.set(row.user_id, { ...base, status: 'online', canInvite: false });
      continue;
    }
    const total = row.game_mode ? lobbyCapacityForGameMode(row.game_mode, row.room_game) : null;
    const seats = total && row.occupied !== null ? { seats: { taken: row.occupied, total } } : {};
    if (row.invite_code && declares(socket.data, row.room_game) && declaresRoomOptions(socket.data, row)) {
      const full = total !== null && (row.occupied ?? 0) >= total;
      result.set(row.user_id, { ...base, ...seats, status: 'hosting', inviteCode: full ? undefined : row.invite_code });
    } else {
      // A waiting seat is online, but cannot accept another room invitation.
      result.set(row.user_id, { ...base, ...seats, status: 'online', canInvite: false });
    }
  }
  // A Redis-only queue search or queue Auction outranks a room seat; a live match or search from Postgres stays.
  const open = ids.filter((id) => !result.has(id) || result.get(id)!.stage === 'lobby');
  for (const [id, state] of await softly('queues', fromRedis(open), new Map())) {
    result.set(id, {
      friendId: id,
      ...state,
      status: state.stage === 'playing' ? 'playing' : 'online',
      ...(state.stage === 'searching' ? { canInvite: false as const } : {}),
    });
  }
  const redis = getRedisClient();
  const free = ids.filter((id) => !result.has(id));
  const flags = redis?.isReady && free.length
    ? await softly('idle', redis.mGet(free.map((id) => idleKeys(id)[1])), [] as Array<string | null>)
    : [];
  free.forEach((id, i) => result.set(id, { friendId: id, status: 'online', ...(flags[i] === '1' ? { idle: true as const } : {}) }));
  return result;
}

export interface ActivityCounts {
  playing: number;
  searching: number;
  /** In a room that has not started, or sitting a running room game out. */
  waiting: number;
  /** How many of those playing are in each game, by its internal key ('' when the row names none). */
  games: Record<string, number>;
}

const COUNT_BATCH = 500;
/** No new batch starts after this long: a count this slow is given up, not left running behind the next one. */
const COUNT_DEADLINE_MS = 10_000;

/**
 * The same answer as the friends list, counted over everybody given. Unlike there, a lookup that fails throws: a
 * count must never read "nobody is playing" when it could not look.
 */
export async function countActivities(ids: string[]): Promise<ActivityCounts> {
  const needRedis = () => {
    if (!getRedisClient()?.isReady) throw new Error('Redis is not ready');
  };
  needRedis();
  const counts: ActivityCounts = { playing: 0, searching: 0, waiting: 0, games: {} };
  const startedAt = Date.now();
  for (let i = 0; i < ids.length; i += COUNT_BATCH) {
    if (Date.now() - startedAt > COUNT_DEADLINE_MS) throw new Error('Counting what players do took too long');
    const batch = ids.slice(i, i + COUNT_BATCH);
    const found = new Map<string, { stage: Stage; game: string | null }>();
    const rows = await withStatementTimeout(async (t) => {
      const tx = t as unknown as typeof sql;
      // Asked on this connection, not through hasQueueTables(): that one wants a second connection, and reads a
      // failure as "no such tables", which would leave every search out without a word.
      const [tables] = await tx<Array<{ ok: boolean }>>`SELECT ${queueTablesExist(tx)} AS ok`;
      return queryDatabase(batch, tables.ok, tx);
    }, 5_000);
    for (const row of rows) found.set(row.user_id, row);
    const open = batch.filter((id) => !found.has(id) || found.get(id)!.stage === 'lobby');
    // Again, as it may have dropped during the database read: fromRedis() then answers "nobody" instead of failing.
    needRedis();
    for (const [id, state] of await fromRedis(open)) found.set(id, state);
    for (const { stage, game } of found.values()) {
      if (stage === 'searching') counts.searching += 1;
      else if (stage === 'lobby') counts.waiting += 1;
      else {
        counts.playing += 1;
        counts.games[game ?? ''] = (counts.games[game ?? ''] ?? 0) + 1;
      }
    }
  }
  return counts;
}

export async function lastSeen(ids: string[]): Promise<Map<string, number>> {
  const redis = getRedisClient();
  if (!ids.length || !redis?.isReady) return new Map();
  const values = await softly('last seen', redis.mGet(ids.map(seenKey)), [] as Array<string | null>);
  return new Map(ids.flatMap((id, i) => (values[i] ? [[id, Number(values[i])] as const] : [])));
}
