import { logger } from './logger.js';
import { acquireLock, releaseLock } from '../realtime/locks.js';
import { getRedisClient } from '../realtime/redis.js';

const pendingLoads = new Map<string, Promise<unknown>>();
const invalidatedLoads = new WeakSet<Promise<unknown>>();

/** Rejects when Redis has not answered in `ms`: one that hangs must not hold whoever waits for it. Without `ms`: as long as it takes. */
async function answered<T>(work: Promise<T>, ms?: number): Promise<T> {
  if (ms === undefined) return work;
  let timer: NodeJS.Timeout | undefined;
  // What comes of it later is nobody's any more.
  work.catch(() => undefined);
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('redis_no_answer')), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Cache shared, JSON-serializable read models in Redis while coalescing cache
 * misses inside each replica. Redis is an optimization only: an unavailable
 * cache falls back to the live loader without changing endpoint behavior.
 * `answerMs`: how long each word of Redis is waited for; then it counts as unavailable.
 */
export async function getOrLoadJson<T>(
  key: string,
  ttlSeconds: number,
  loader: () => Promise<T>,
  answerMs?: number,
): Promise<T> {
  if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) {
    throw new Error('ttlSeconds must be a positive integer.');
  }

  const redis = getRedisClient();
  if (redis?.isOpen) {
    try {
      const raw = await answered(redis.get(key), answerMs);
      if (raw !== null) return JSON.parse(raw) as T;
    } catch (err) {
      logger.warn({ err, key }, 'Shared JSON cache read failed');
    }
  }

  const pending = pendingLoads.get(key) as Promise<T> | undefined;
  if (pending) return pending;

  let load!: Promise<T>;
  load = (async () => {
    const value = await loader();
    if (redis?.isOpen && !invalidatedLoads.has(load)) {
      try {
        await answered(redis.set(key, JSON.stringify(value), { EX: ttlSeconds }), answerMs);
      } catch (err) {
        logger.warn({ err, key }, 'Shared JSON cache write failed');
      }
    }
    return value;
  })();
  pendingLoads.set(key, load);
  try {
    return await load;
  } finally {
    if (pendingLoads.get(key) === load) pendingLoads.delete(key);
  }
}

/**
 * As above for what is dear to work out: of all replicas one works it out, the others wait for it, at most `waitMs`. When the one
 * that works gives up, the next one takes over. With the shared cache away, or silent for `answerMs`, each replica does it for itself.
 */
export async function getOrLoadJsonOnce<T>(key: string, ttlSeconds: number, loader: () => Promise<T>, { waitMs, answerMs, pauseMs = 150 }: { waitMs: number; answerMs: number; pauseMs?: number }): Promise<T> {
  const until = Date.now() + waitMs;
  const turn = `${key}:turn`;
  for (;;) {
    const redis = getRedisClient();
    if (!redis?.isOpen) return loadHere(key, loader);
    let mine: string | undefined;
    try {
      const raw = await answered(redis.get(key), answerMs);
      if (raw !== null) return JSON.parse(raw) as T;
      const asked = acquireLock(turn, waitMs);
      try { mine = (await answered(asked, answerMs)).token; } catch (err) {
        // Got after all, when nobody waited for it any more: the others must not wait for us.
        void asked.then((lock) => (lock.token ? releaseLock(turn, lock.token) : undefined)).catch(() => undefined);
        throw err;
      }
    } catch (err) {
      logger.warn({ err, key }, 'Shared JSON cache turn failed');
      return loadHere(key, loader);
    }
    if (mine) {
      try {
        return await getOrLoadJson(key, ttlSeconds, loader, answerMs);
      } finally {
        // Only while it is still ours: one that ran out may be another replica's by now.
        await answered(releaseLock(turn, mine), answerMs).catch(() => undefined);
      }
    }
    if (Date.now() >= until) throw new Error('Nobody worked it out in time');
    await new Promise((resolve) => { setTimeout(resolve, pauseMs); });
  }
}
/** Once in this replica at a time, without the shared cache. */
async function loadHere<T>(key: string, loader: () => Promise<T>): Promise<T> {
  const pending = pendingLoads.get(key) as Promise<T> | undefined;
  if (pending) return pending;
  const load = loader();
  pendingLoads.set(key, load);
  try { return await load; } finally { if (pendingLoads.get(key) === load) pendingLoads.delete(key); }
}

/** Leaves a value for the other replicas; without the shared cache nothing happens. */
export async function writeJsonCache(key: string, ttlSeconds: number, value: unknown): Promise<void> {
  const redis = getRedisClient();
  if (redis?.isReady) await redis.set(key, JSON.stringify(value), { EX: ttlSeconds });
}

/** Read-only lookup: a miss returns null and never writes anything. */
export async function readJsonCache<T>(key: string): Promise<T | null> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return null;
  try {
    const raw = await redis.get(key);
    return raw === null ? null : (JSON.parse(raw) as T);
  } catch (err) {
    logger.warn({ err, key }, 'Shared JSON cache read failed');
    return null;
  }
}

/**
 * Remove exact shared-cache keys after a write changes their source data.
 * Pending in-process loads are forgotten too, so a request arriving after the
 * invalidation cannot attach to an older load that is still resolving.
 */
export async function deleteJsonCacheKeys(keys: string[]): Promise<void> {
  const uniqueKeys = [...new Set(keys)];
  if (uniqueKeys.length === 0) return;

  for (const key of uniqueKeys) {
    const pending = pendingLoads.get(key);
    if (pending) invalidatedLoads.add(pending);
    pendingLoads.delete(key);
  }

  const redis = getRedisClient();
  if (!redis?.isOpen) return;
  try {
    await redis.del(uniqueKeys);
  } catch (err) {
    logger.warn({ err, keys: uniqueKeys }, 'Shared JSON cache invalidation failed');
  }
}
