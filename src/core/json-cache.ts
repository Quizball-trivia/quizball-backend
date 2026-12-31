import { logger } from './logger.js';
import { getRedisClient } from '../realtime/redis.js';

const pendingLoads = new Map<string, Promise<unknown>>();
const invalidatedLoads = new WeakSet<Promise<unknown>>();

/**
 * Cache shared, JSON-serializable read models in Redis while coalescing cache
 * misses inside each replica. Redis is an optimization only: an unavailable
 * cache falls back to the live loader without changing endpoint behavior.
 */
export async function getOrLoadJson<T>(
  key: string,
  ttlSeconds: number,
  loader: () => Promise<T>
): Promise<T> {
  if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) {
    throw new Error('ttlSeconds must be a positive integer.');
  }

  const redis = getRedisClient();
  if (redis?.isOpen) {
    try {
      const raw = await redis.get(key);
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
        await redis.set(key, JSON.stringify(value), { EX: ttlSeconds });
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
 * As above for what is dear to work out: of all replicas one works it out, the others wait for it, at most `waitMs`. With the
 * shared cache away each replica does it for itself. When the one that works gives up, the next one takes over.
 */
export async function getOrLoadJsonOnce<T>(key: string, ttlSeconds: number, loader: () => Promise<T>, waitMs: number, pause = 150): Promise<T> {
  const until = Date.now() + waitMs;
  const turn = `${key}:turn`;
  for (;;) {
    const redis = getRedisClient();
    if (!redis?.isOpen) return getOrLoadJson(key, ttlSeconds, loader);
    let mine: boolean;
    try {
      const raw = await redis.get(key);
      if (raw !== null) return JSON.parse(raw) as T;
      mine = (await redis.set(turn, '1', { NX: true, PX: waitMs })) === 'OK';
    } catch (err) {
      logger.warn({ err, key }, 'Shared JSON cache turn failed');
      return getOrLoadJson(key, ttlSeconds, loader);
    }
    if (mine) {
      try {
        return await getOrLoadJson(key, ttlSeconds, loader);
      } finally {
        await redis.del(turn).catch(() => undefined);
      }
    }
    if (Date.now() >= until) throw new Error('Nobody worked it out in time');
    await new Promise((resolve) => { setTimeout(resolve, pause); });
  }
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
