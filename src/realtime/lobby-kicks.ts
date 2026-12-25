import { getRedisClient } from './redis.js';

/** Longer than any waiting room lives (the janitor clears abandoned ones after two hours). */
const KICK_TTL_SEC = 24 * 60 * 60;
const keyOf = (lobbyId: string) => `lobby:kicked:${lobbyId}`;

/** Without Redis (a single local server), like the room locks. */
const local = new Map<string, { users: Set<string>; expiresAt: number }>();

/** Players the host removed from a room. They cannot come back to it by its code, its link or a rematch.
 * True when this call is the one that barred the player: only that caller may undo it. */
export async function markKicked(lobbyId: string, userId: string): Promise<boolean> {
  const redis = getRedisClient();
  if (redis?.isOpen) {
    const [added] = await redis.multi().sAdd(keyOf(lobbyId), userId).expire(keyOf(lobbyId), KICK_TTL_SEC).exec();
    return Number(added) === 1;
  }
  const now = Date.now();
  for (const [id, entry] of local) if (entry.expiresAt <= now) local.delete(id);
  const users = local.get(lobbyId)?.users ?? new Set<string>();
  const added = !users.has(userId);
  users.add(userId);
  local.set(lobbyId, { users, expiresAt: now + KICK_TTL_SEC * 1000 });
  return added;
}

/** The removal did not happen, or the host invited the player again. */
export async function clearKicked(lobbyId: string, userId: string): Promise<void> {
  const redis = getRedisClient();
  // Both: a kick written here while Redis was away must not outlive its undoing.
  local.get(lobbyId)?.users.delete(userId);
  if (redis?.isOpen) await redis.sRem(keyOf(lobbyId), userId);
}

export async function wasKicked(lobbyId: string, userId: string): Promise<boolean> {
  // A kick made while Redis was reconnecting is only here: it still counts once Redis is back.
  const entry = local.get(lobbyId);
  if (entry !== undefined && entry.expiresAt > Date.now() && entry.users.has(userId)) return true;
  const redis = getRedisClient();
  return redis?.isOpen ? Boolean(await redis.sIsMember(keyOf(lobbyId), userId)) : false;
}
