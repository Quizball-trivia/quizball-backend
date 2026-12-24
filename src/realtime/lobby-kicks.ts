import { getRedisClient } from './redis.js';

/** Longer than any waiting room lives (the janitor clears abandoned ones after two hours). */
const KICK_TTL_SEC = 24 * 60 * 60;
const keyOf = (lobbyId: string) => `lobby:kicked:${lobbyId}`;

/** Without Redis (a single local server), like the room locks. */
const local = new Map<string, Set<string>>();

/** Players the host removed from a room. They cannot come back to it by its code, its link or a rematch. */
export async function markKicked(lobbyId: string, userId: string): Promise<void> {
  const redis = getRedisClient();
  if (redis?.isOpen) {
    await redis.multi().sAdd(keyOf(lobbyId), userId).expire(keyOf(lobbyId), KICK_TTL_SEC).exec();
    return;
  }
  const kicked = local.get(lobbyId) ?? new Set<string>();
  kicked.add(userId);
  local.set(lobbyId, kicked);
  if (local.size > 1_000) local.delete(local.keys().next().value!);
}

/** The removal did not happen, or the host invited the player again. */
export async function clearKicked(lobbyId: string, userId: string): Promise<void> {
  const redis = getRedisClient();
  if (redis?.isOpen) {
    await redis.sRem(keyOf(lobbyId), userId);
    return;
  }
  local.get(lobbyId)?.delete(userId);
}

export async function wasKicked(lobbyId: string, userId: string): Promise<boolean> {
  const redis = getRedisClient();
  if (redis?.isOpen) return Boolean(await redis.sIsMember(keyOf(lobbyId), userId));
  return local.get(lobbyId)?.has(userId) ?? false;
}
