import { getRedisClient } from '../redis.js';

type SearchGame = 'auction' | 'grid';

/** A phone can sleep for hours on a search page and ask for that search when it wakes. */
const REMEMBER_SEC = 24 * 60 * 60;
/** Longer than any start takes to be prepared. */
const CANCEL_COUNT_SEC = 60 * 60;
const cancelledKey = (firstId: string) => `search:cancelled:${firstId}`;
const firstIdKey = (searchId: string) => `search:first:${searchId}`;
const cancelCountKey = (game: SearchGame, userId: string, kind: 'any' | 'unnamed') => `search:cancels:${game}:${kind}:${userId}`;

/** A resumed search gets a new id each time, on each device: all of them are the search the player first pressed. */
async function firstIdOf(searchId: string): Promise<string> {
  return await getRedisClient()?.get(firstIdKey(searchId)) ?? searchId;
}

/**
 * Searches their player cancelled. A tab that was offline then still shows its search, and asks to resume it once it is
 * back: that one is over, unlike a search the server lost or dropped with the connection.
 */
export async function rememberCancelledSearch(searchId: string): Promise<void> {
  const redis = getRedisClient();
  if (redis?.isOpen) await redis.set(cancelledKey(await firstIdOf(searchId)), '1', { EX: REMEMBER_SEC });
}

export async function rememberResumedSearch(input: { resume?: boolean; searchId?: string }, searchId: string): Promise<void> {
  const redis = getRedisClient();
  if (input.resume && input.searchId && redis?.isOpen) await redis.set(firstIdKey(searchId), await firstIdOf(input.searchId), { EX: REMEMBER_SEC });
}

export async function isSearchCancelled(searchId: string): Promise<boolean> {
  const redis = getRedisClient();
  return Boolean(redis?.isOpen && await redis.get(cancelledKey(await firstIdOf(searchId))));
}

export async function resumesCancelledSearch(input: { resume?: boolean; searchId?: string }): Promise<boolean> {
  return Boolean(input.resume && input.searchId && await isSearchCancelled(input.searchId));
}

export async function isSameSearch(a: string, b: string): Promise<boolean> {
  return a === b || await firstIdOf(a) === await firstIdOf(b);
}

/** A cancel, counted before it waits for anything, so a start still being prepared sees that one came since. */
export async function countCancel(game: SearchGame, userId: string, named: boolean): Promise<void> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return;
  for (const key of named ? [cancelCountKey(game, userId, 'any')] : [cancelCountKey(game, userId, 'any'), cancelCountKey(game, userId, 'unnamed')]) {
    await redis.incr(key);
    await redis.expire(key, CANCEL_COUNT_SEC);
  }
}

/**
 * Called when a start comes in; the answer tells, at any later moment, whether it has been cancelled. A press is stopped
 * by a cancel that knew no id (it may mean this very search); a page resuming a search it knows no id of (a reload), by
 * any cancel.
 */
export async function watchCancels(
  game: SearchGame,
  userId: string,
  input: { resume?: boolean; searchId?: string },
): Promise<() => Promise<boolean>> {
  const key = cancelCountKey(game, userId, input.resume && !input.searchId ? 'any' : 'unnamed');
  const count = async () => {
    const redis = getRedisClient();
    return Number(redis?.isOpen ? await redis.get(key) : 0);
  };
  const before = await count().catch(() => Infinity);
  return async () => await resumesCancelledSearch(input) || await count() > before;
}
