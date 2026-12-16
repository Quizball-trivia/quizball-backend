import { z } from 'zod';
import { sql } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import { lobbyCapacityForGameMode } from '../../modules/lobbies/lobby-capacity.js';
import { isPartnerOrStaff } from '../../modules/users/account-kind.js';
import { friendPresets, type FriendActivity, type FriendsResult } from '../friend-chat.types.js';
import { declares, declaresRoomOptions } from '../client-games.js';
import { getRedisClient } from '../redis.js';
import { allowDuelOperation } from '../services/duel-rate-limit.service.js';
import type { QuizballServer, QuizballSocket } from '../socket-server.js';
import type { LobbyGameMode } from '../socket.types.js';

const friendId = z
  .string()
  .uuid()
  .transform((id) => id.toLowerCase());
const command = z.discriminatedUnion('op', [
  z.object({ op: z.literal('list') }).strict(),
  z.object({ op: z.literal('history'), friendId }).strict(),
  z.object({ op: z.literal('read'), friendId, through: z.number().int().positive().safe() }).strict(),
  z.object({ op: z.literal('send'), friendId, preset: z.enum(friendPresets) }).strict(),
]);

// Scope the conversation to this friendship. Removing and re-adding a friend starts a fresh history.
async function memberships(viewer: string, target?: string) {
  return sql<{ id: string; friend_id: string }[]>`
    SELECT f.id, other.id AS friend_id FROM friendships f
    JOIN users me ON me.id = ${viewer}::uuid
    JOIN users other ON other.id = CASE WHEN f.user_low_id = me.id THEN f.user_high_id ELSE f.user_low_id END
    WHERE (f.user_low_id = me.id OR f.user_high_id = me.id)
      ${target ? sql`AND other.id = ${target}::uuid` : sql``}
      AND NOT (me.is_deleted OR me.is_banned OR me.is_guest OR other.is_deleted OR other.is_banned OR other.is_guest)
      AND me.deleted_at IS NULL AND me.pending_deletion_at IS NULL AND me.partner_slug IS NULL AND me.role <> 'partner_staff'
      AND other.deleted_at IS NULL AND other.pending_deletion_at IS NULL AND other.partner_slug IS NULL AND other.role <> 'partner_staff'
      AND NOT (other.is_ai AND other.ai_kind IS NOT DISTINCT FROM 'staged')
  `;
}

async function activities(ids: string[], socket: QuizballSocket) {
  if (!ids.length) return new Map<string, FriendActivity>();
  const rows = await sql<
    {
      user_id: string;
      playing: boolean;
      game_mode: LobbyGameMode;
      room_game: string | null;
      room_options: unknown;
      duel_game: string | null;
      invite_code: string | null;
      occupied: number;
    }[]
  >`
    WITH busy AS (
      SELECT mp.user_id, true AS playing, m.lobby_id, 0 AS priority
      FROM match_players mp JOIN matches m ON m.id = mp.match_id
      WHERE mp.user_id = ANY(${sql.array(ids)}::uuid[]) AND m.status = 'active'
      UNION ALL
      SELECT lm.user_id, l.status = 'active', l.id, CASE WHEN l.status = 'active' THEN 1 ELSE 2 END
      FROM lobby_members lm JOIN lobbies l ON l.id = lm.lobby_id
      WHERE lm.user_id = ANY(${sql.array(ids)}::uuid[]) AND l.status IN ('active','waiting')
    )
    SELECT DISTINCT ON (b.user_id) b.user_id, b.playing, l.game_mode, l.room_game, l.room_options, l.duel_game,
      CASE WHEN NOT b.playing AND l.is_public AND l.mode = 'friendly' AND l.status = 'waiting'
             AND l.host_user_id = b.user_id THEN l.invite_code END AS invite_code,
      (SELECT count(*)::int FROM lobby_members seats WHERE seats.lobby_id = l.id) AS occupied
    FROM busy b LEFT JOIN lobbies l ON l.id = b.lobby_id ORDER BY b.user_id, b.priority, l.updated_at DESC
  `;
  const result = new Map<string, FriendActivity>();
  for (const row of rows) {
    const game = row.room_game ?? row.duel_game ?? row.game_mode;
    if (row.invite_code && declares(socket.data, row.room_game) && declaresRoomOptions(socket.data, row)) {
      const full = row.occupied >= lobbyCapacityForGameMode(row.game_mode, row.room_game);
      result.set(row.user_id, {
        friendId: row.user_id,
        status: 'hosting',
        game,
        inviteCode: full ? undefined : row.invite_code,
      });
    } else {
      // A waiting seat is online, but cannot accept another room invitation.
      result.set(row.user_id, row.playing
        ? { friendId: row.user_id, status: 'playing', game }
        : { friendId: row.user_id, status: 'online', canInvite: false });
    }
  }
  return result;
}

// Serialize writes and read receipts across API replicas. Only acknowledge messages actually displayed.
// Keep the last 40 presets and expire an idle conversation after a week. A timestamp floor avoids
// reusing an old sequence number if the key has expired while a tab was asleep.
const update = `
local key = KEYS[1]
local rows = cjson.decode(redis.call('HGET',key,'messages') or '[]')
local recipient = ARGV[1]
local changed = 0
if ARGV[2] == 'send' then
  local id = math.max(tonumber(ARGV[5]), (#rows > 0 and rows[#rows].id or 0) + 1)
  table.insert(rows, {id=id, from=ARGV[3], preset=ARGV[4]})
  if #rows > 40 then table.remove(rows, 1) end
  changed = 1
end
local through = tonumber(ARGV[4]) or 0
local summaries = {}
for _,row in ipairs(rows) do
  if row.from ~= recipient and row.id <= through and not row.seen then row.seen = true; changed = 1 end
  if not row.seen then
    local summary = summaries[row.from] or {count=0}
    summary.count = summary.count + 1
    summary.last = row.preset
    summaries[row.from] = summary
  end
end
if changed == 1 then
  redis.call('HSET',key,'messages',cjson.encode(rows))
  for _,user in ipairs({ARGV[3],ARGV[6]}) do
    local summary = summaries[user == ARGV[3] and ARGV[6] or ARGV[3]]
    if summary then redis.call('HSET',key,user,cjson.encode(summary))
    else redis.call('HDEL',key,user) end
  end
  if ARGV[2] == 'send' then redis.call('EXPIRE',key,604800) end
end
return changed
`;

const key = (id: string) => 'friends:chat:' + id;

async function run(io: QuizballServer, socket: QuizballSocket, cmd: z.infer<typeof command>): Promise<FriendsResult> {
  const viewer = socket.data.user.id;
  const redis = getRedisClient();
  if (!redis?.isReady) return { ok: false, error: 'unavailable' };
  if (!(await allowDuelOperation(viewer + ':' + cmd.op, cmd.op === 'send' ? 'sync' : 'command', 'friends'))) {
    return { ok: false, error: 'limited' };
  }
  const links = await memberships(viewer, cmd.op === 'list' ? undefined : cmd.friendId);
  if (cmd.op === 'list') {
    if (!links.length) return { ok: true, friends: [] };
    const ids = links.map((link) => link.friend_id);
    // node-redis pipelines concurrent HGETs in the same tick. Skip loading entire histories.
    const [active, summaries] = await Promise.all([
      redis.smIsMember('presence:online_users', ids).then(async (flags) => {
        const online = ids.filter((_, i) => Number(flags[i]) === 1);
        const states = await activities(online, socket);
        for (const friendId of online) if (!states.has(friendId)) states.set(friendId, { friendId, status: 'online' });
        return states;
      }),
      Promise.all(links.map((link) => redis.hGet(key(link.id), viewer))),
    ]);
    const friends = ids.map((id, i): FriendActivity => ({
      ...(active.get(id) ?? { friendId: id, status: 'offline' }),
      unread: summaries[i] ? JSON.parse(summaries[i]) : undefined,
    }));
    return { ok: true, friends };
  }
  if (!links.length) return { ok: false, error: 'forbidden' };
  const conversation = key(links[0].id);
  if (cmd.op === 'history') {
    const rows = JSON.parse(
      (await redis.hGet(conversation, 'messages')) ?? '[]',
    ) as import('../friend-chat.types.js').FriendMessage[];
    return { ok: true, messages: rows.map(({ id, from, preset }) => ({ id, from, preset })) };
  }
  const changed = await redis.eval(update, {
    keys: [conversation],
    arguments: [
      cmd.op === 'send' ? cmd.friendId : viewer,
      cmd.op,
      viewer,
      cmd.op === 'send' ? cmd.preset : String(cmd.through),
      String(Date.now()),
      cmd.friendId,
    ],
  });
  if (changed) {
    io.to('user:' + viewer).emit('friends:changed', { friendId: cmd.friendId, read: cmd.op === 'read' });
    if (cmd.op === 'send') io.to('user:' + cmd.friendId).emit('friends:changed', { friendId: viewer });
  }
  return { ok: true, updated: true };
}

export function registerFriendsHandlers(io: QuizballServer, socket: QuizballSocket) {
  socket.on('friends:command', async (payload, ack) => {
    if (typeof ack !== 'function') return;
    const user = socket.data.user;
    const parsed = command.safeParse(payload);
    if (!parsed.success || socket.data.partner || user.is_guest || isPartnerOrStaff(user)) {
      return ack({ ok: false, error: 'forbidden' });
    }
    try {
      ack(await run(io, socket, parsed.data));
    } catch (err) {
      logger.warn({ err, userId: user.id }, 'Friends command failed');
      ack({ ok: false, error: 'unavailable' });
    }
  });
}
