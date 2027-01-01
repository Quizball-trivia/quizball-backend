import type { RedisAdapter } from '@socket.io/redis-adapter';
import { logger } from '../core/logger.js';
import { ONLINE_USERS_KEY } from './friend-presence.js';
import { acquireLock } from './locks.js';
import { getRedisClient } from './redis.js';
import type { QuizballServer } from './socket-server.js';

export const ONLINE_SWEEP_MS = 60_000;
/** Shorter than the interval, so one server sweeps each minute and a crashed one never blocks the next. */
const SWEEP_LOCK_MS = 50_000;
/** At most this many are checked a minute; the rest wait for the next sweep. */
const MAX_PER_SWEEP = 300;
const AT_ONCE = 10;

/**
 * Keeps the online list true. A player leaves it when the last tab disconnects, so a server that dies leaves its
 * players in there for good. Every server puts its own connected players back (a connect racing another tab's
 * disconnect can lose one), and one server a minute takes out whoever has no socket on any server.
 */
export async function sweepOnlineUsers(io: QuizballServer, takeOffline: (userId: string) => Promise<void>): Promise<void> {
  const redis = getRedisClient();
  if (!redis?.isReady) return;
  const mine = new Set<string>();
  for (const socket of io.sockets.sockets.values()) {
    if (socket.connected && socket.data.user && !socket.data.partner) mine.add(socket.data.user.id);
  }
  if (mine.size > 0) await redis.sAdd(ONLINE_USERS_KEY, [...mine]);

  if (!(await acquireLock('presence:sweep', SWEEP_LOCK_MS)).acquired) return;
  const listed = await redis.sMembers(ONLINE_USERS_KEY);
  // Asks every server and throws when one does not answer, so a slow server never makes its players look gone.
  const adapter = io.of('/').adapter as Partial<Pick<RedisAdapter, 'allRooms'>>;
  if (!adapter.allRooms) return;
  const rooms = await adapter.allRooms();
  const gone = listed.filter((id) => !rooms.has(`user:${id}`)).slice(0, MAX_PER_SWEEP);
  // Each is looked up once more under its own lock, so somebody who came back meanwhile stays.
  for (let i = 0; i < gone.length; i += AT_ONCE) await Promise.all(gone.slice(i, i + AT_ONCE).map(takeOffline));
  if (gone.length > 0) logger.info({ checked: gone.length, listed: listed.length }, 'Online users sweep');
}
