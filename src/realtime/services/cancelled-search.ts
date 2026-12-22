import { getRedisClient } from '../redis.js';

/** Longer than any search lives: after this nobody still shows one that was cancelled. */
const REMEMBER_SEC = 15 * 60;
const keyOf = (searchId: string) => `search:cancelled:${searchId}`;

/**
 * Searches their player cancelled. A tab that was offline then still shows its search, and asks to resume it once it is
 * back: that one is over, unlike a search the server lost or dropped with the connection.
 */
export async function rememberCancelledSearch(searchId: string): Promise<void> {
  const redis = getRedisClient();
  if (redis?.isOpen) await redis.set(keyOf(searchId), '1', { EX: REMEMBER_SEC });
}

export async function resumesCancelledSearch(input: { resume?: boolean; searchId?: string }): Promise<boolean> {
  const redis = getRedisClient();
  return Boolean(input.resume && input.searchId && redis?.isOpen && await redis.get(keyOf(input.searchId)));
}
