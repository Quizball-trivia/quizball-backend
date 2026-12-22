import { getRedisClient } from '../redis.js';

/** A phone can sleep for hours on a search page and ask for that search when it wakes. */
const REMEMBER_SEC = 24 * 60 * 60;
const keyOf = (searchId: string) => `search:cancelled:${searchId}`;
const cameFromKey = (searchId: string) => `search:resumed:${searchId}`;
/** One per lost connection of a single search. */
const MAX_RESUMES = 50;

/**
 * Searches their player cancelled. A tab that was offline then still shows its search, and asks to resume it once it is
 * back: that one is over, unlike a search the server lost or dropped with the connection.
 */
export async function rememberCancelledSearch(searchId: string): Promise<void> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return;
  let ended: string | null = searchId;
  for (let i = 0; ended && i < MAX_RESUMES; i += 1) {
    await redis.set(keyOf(ended), '1', { EX: REMEMBER_SEC });
    ended = await redis.get(cameFromKey(ended));
  }
}

/** A resumed search gets a new id, while other tabs may still show the old one: cancelling it ends both. */
export async function rememberResumedSearch(input: { resume?: boolean; searchId?: string }, searchId: string): Promise<void> {
  const redis = getRedisClient();
  if (input.resume && input.searchId && redis?.isOpen) await redis.set(cameFromKey(searchId), input.searchId, { EX: REMEMBER_SEC });
}

export async function resumesCancelledSearch(input: { resume?: boolean; searchId?: string }): Promise<boolean> {
  const redis = getRedisClient();
  return Boolean(input.resume && input.searchId && redis?.isOpen && await redis.get(keyOf(input.searchId)));
}
