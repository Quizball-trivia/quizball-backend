import { randomUUID } from 'node:crypto';
import { logger } from '../../core/logger.js';
import { getRedisClient } from '../../realtime/redis.js';
import { georgiaToday } from '../analytics-board/analytics-board.days.js';

/**
 * Shared 2-tier (L1 memory + L2 Redis) Stale-While-Revalidate cache for HQ
 * analytics payloads (`players`, `website`, `main`). Mirrors the proven
 * analytics-board tile cache so every HQ analytics view responds in <5ms from
 * Redis/memory and never stampedes Postgres across Railway replicas.
 */

const KEY_PREFIX = 'hq:analytics:v1';
const LOCK_PREFIX = 'hq:analytics:lock:v1';
const REDIS_TTL_SEC = 24 * 60 * 60;
const LOCK_TTL_MS = 60_000;
const FRESH_MS = 5 * 60_000;
const STALE_MS = 30 * 60_000;

interface Entry<T> {
  at: number;
  day: string;
  value: T;
}

const l1 = new Map<string, Entry<unknown>>();
const inflight = new Map<string, Promise<unknown>>();

function setL1<T>(key: string, entry: Entry<T>): void {
  for (const [k, existing] of l1) {
    if (existing.day !== entry.day) l1.delete(k);
  }
  l1.set(key, entry);
}

const redisKey = (day: string, scope: string) => `${KEY_PREFIX}:${day}:${scope}`;
const lockKey = (day: string, scope: string) => `${LOCK_PREFIX}:${day}:${scope}`;

async function readRedis<T>(day: string, scope: string): Promise<Entry<T> | null> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return null;
  try {
    const raw = await redis.get(redisKey(day, scope));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Entry<T>;
    if (!parsed || typeof parsed.at !== 'number' || parsed.day !== day) return null;
    return parsed;
  } catch (err) {
    logger.warn({ err, scope }, 'hq analytics: redis read failed');
    return null;
  }
}

async function writeRedis<T>(entry: Entry<T>, scope: string): Promise<void> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return;
  try {
    await redis.set(redisKey(entry.day, scope), JSON.stringify(entry), { EX: REDIS_TTL_SEC });
  } catch (err) {
    logger.warn({ err, scope }, 'hq analytics: redis write failed');
  }
}

async function tryAcquireLock(day: string, scope: string): Promise<string | null> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return 'local';
  const token = randomUUID();
  try {
    const ok = await redis.set(lockKey(day, scope), token, { NX: true, PX: LOCK_TTL_MS });
    return ok === 'OK' ? token : null;
  } catch {
    return 'local';
  }
}

async function releaseLock(day: string, scope: string, token: string): Promise<void> {
  if (token === 'local') return;
  const redis = getRedisClient();
  if (!redis?.isOpen) return;
  try {
    const cur = await redis.get(lockKey(day, scope));
    if (cur === token) await redis.del(lockKey(day, scope));
  } catch {
    // expires automatically
  }
}

export interface HqCacheOptions {
  fresh?: boolean;
  now?: () => number;
}

/**
 * Read a cached HQ analytics value:
 * - L1 fresh (<5m, same Georgia day) → immediate hit
 * - L2 Redis hit (same Georgia day) → promote to L1; if older than 5m, serve stale & refresh in background
 * - Cold miss or `fresh: true` → single-flight compute, store in L1 + L2 Redis
 */
export function readThroughHqCache<T>(
  scope: string,
  compute: () => Promise<T>,
  opts: HqCacheOptions = {},
): Promise<T> {
  const now = opts.now ?? Date.now;
  const day = georgiaToday();
  const key = `${day}:${scope}`;

  const computeAndStore = (background: boolean): Promise<T> => {
    const existing = inflight.get(key) as Promise<T> | undefined;
    if (existing) return existing;
    const task = (async (): Promise<T> => {
      let token: string | null = null;
      if (background && getRedisClient()?.isOpen) {
        token = await tryAcquireLock(day, scope);
        if (!token) {
          const cur = l1.get(key) as Entry<T> | undefined;
          if (cur) return cur.value;
        }
      }
      try {
        const value = await compute();
        const entry: Entry<T> = { at: now(), day, value };
        setL1(key, entry);
        if (getRedisClient()?.isOpen) await writeRedis(entry, scope);
        return value;
      } finally {
        if (token) await releaseLock(day, scope, token);
      }
    })().finally(() => {
      if (inflight.get(key) === task) inflight.delete(key);
    });
    inflight.set(key, task);
    return task;
  };

  if (opts.fresh) return computeAndStore(false);

  const mem = l1.get(key) as Entry<T> | undefined;
  if (mem) {
    const age = now() - mem.at;
    if (age < FRESH_MS) return Promise.resolve(mem.value);
    if (age < STALE_MS) {
      computeAndStore(true).catch((err) => logger.warn({ err, scope }, 'hq analytics: background refresh failed'));
      return Promise.resolve(mem.value);
    }
    return computeAndStore(false);
  }

  if (!getRedisClient()?.isOpen) return computeAndStore(false);

  return readRedis<T>(day, scope).then((remote) => {
    if (remote) {
      l1.set(key, remote);
      const age = now() - remote.at;
      if (age < FRESH_MS) return remote.value;
      if (age < STALE_MS) {
        computeAndStore(true).catch((err) => logger.warn({ err, scope }, 'hq analytics: background refresh failed'));
        return remote.value;
      }
    }
    return computeAndStore(false);
  });
}

/** Warm a single HQ cache scope if cold or stale (called by the cluster-leased background warmer). */
export async function warmHqCacheScope<T>(
  scope: string,
  compute: () => Promise<T>,
  now: () => number = Date.now,
): Promise<'warmed' | 'skipped'> {
  const day = georgiaToday();
  const key = `${day}:${scope}`;
  const mem = l1.get(key) as Entry<T> | undefined;
  if (mem && now() - mem.at < FRESH_MS) return 'skipped';
  const remote = await readRedis<T>(day, scope);
  if (remote) {
    l1.set(key, remote);
    if (now() - remote.at < FRESH_MS) return 'skipped';
  }
  const value = await compute();
  const entry: Entry<T> = { at: now(), day, value };
  l1.set(key, entry);
  await writeRedis(entry, scope);
  return 'warmed';
}

export function clearHqAnalyticsCache(): void {
  l1.clear();
  inflight.clear();
}
