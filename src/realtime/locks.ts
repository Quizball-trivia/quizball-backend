import { randomUUID } from 'crypto';
import { logger } from '../core/logger.js';
import { withSpan } from '../core/tracing.js';
import { getRedisClient } from './redis.js';

// Store tokens for local locks: key -> { token, timeout }
const localLocks = new Map<string, { token: string; timeout: NodeJS.Timeout }>();

// Lua script for atomic compare-and-delete
// Only deletes the key if the value matches the token
const RELEASE_LOCK_SCRIPT = `
  if redis.call("GET", KEYS[1]) == ARGV[1] then
    return redis.call("DEL", KEYS[1])
  else
    return 0
  end
`;

// Atomic compare-and-extend: only renew the TTL if the token still matches.
const EXTEND_LOCK_SCRIPT = `
  if redis.call("GET", KEYS[1]) == ARGV[1] then
    return redis.call("PEXPIRE", KEYS[1], ARGV[2])
  else
    return 0
  end
`;

export interface LockResult {
  acquired: boolean;
  token?: string;
}

export interface WithLockOptions {
  onUnavailable?: () => Error;
}

/**
 * Acquire a distributed lock with a unique token.
 * Returns { acquired: true, token } on success, { acquired: false } on failure.
 * The token MUST be passed to releaseLock() to release the lock.
 */
export async function acquireLock(key: string, ttlMs: number): Promise<LockResult> {
  return withSpan('redis.lock.acquire', {
    'quizball.lock_key': key,
    'quizball.lock_ttl_ms': ttlMs,
  }, async (span) => {
    const token = randomUUID();
    const client = getRedisClient();

    if (client && client.isOpen) {
      span.setAttribute('quizball.lock_backend', 'redis');
      const result = await client.set(key, token, { NX: true, PX: ttlMs });
      const acquired = result === 'OK';
      span.setAttribute('quizball.lock_acquired', acquired);
      if (acquired) {
        return { acquired: true, token };
      }
      return { acquired: false };
    }

    span.setAttribute('quizball.lock_backend', 'local');
    if (localLocks.has(key)) {
      span.setAttribute('quizball.lock_acquired', false);
      return { acquired: false };
    }

    const timeout = setTimeout(() => localLocks.delete(key), ttlMs);
    localLocks.set(key, { token, timeout });
    span.setAttribute('quizball.lock_acquired', true);
    return { acquired: true, token };
  });
}

const STOOD_STILL_MS = 1_000;
const TICK_MS = 100;
const RETRY_AFTER_STANDSTILL_MS = 1_500;

/**
 * Acquire a lock that others hold only briefly, trying again for up to `waitMs`. A process that stood still for seconds
 * finds that time used up before its first retry, although whoever held the lock is about to let go: it gets
 * `RETRY_AFTER_STANDSTILL_MS` more, once. Timers tick on while Redis is merely slow to answer, so that earns nothing.
 */
export async function acquireLockWithin(key: string, ttlMs: number, waitMs: number, stepMs: number): Promise<LockResult> {
  let ticked = performance.now();
  let longestStop = 0;
  const tick = () => {
    const now = performance.now();
    longestStop = Math.max(longestStop, now - ticked);
    ticked = now;
    return now;
  };
  let deadline = ticked + waitMs;
  let extended = false;
  const ticker = setInterval(tick, TICK_MS);
  try {
    for (;;) {
      const lock = await acquireLock(key, ttlMs);
      const now = tick();
      if (!extended && longestStop > STOOD_STILL_MS) {
        extended = true;
        deadline = Math.max(deadline, now + RETRY_AFTER_STANDSTILL_MS);
      }
      if ((lock.acquired && lock.token) || now >= deadline) return lock;
      await new Promise((resolve) => setTimeout(resolve, stepMs));
    }
  } finally {
    clearInterval(ticker);
  }
}

export async function withLock<T>(
  key: string,
  ttlMs: number,
  fn: () => Promise<T>,
  options: WithLockOptions = {}
): Promise<T> {
  const lock = await acquireLock(key, ttlMs);
  if (!lock.acquired || !lock.token) {
    throw options.onUnavailable?.() ?? new Error(`Lock unavailable: ${key}`);
  }

  try {
    return await fn();
  } finally {
    await releaseLock(key, lock.token);
  }
}

/**
 * Release a lock only if we own it (token matches).
 * This prevents accidentally releasing another process's lock.
 */
export async function releaseLock(key: string, token: string): Promise<boolean> {
  return withSpan('redis.lock.release', {
    'quizball.lock_key': key,
  }, async (span) => {
    const client = getRedisClient();

    if (client && client.isOpen) {
      span.setAttribute('quizball.lock_backend', 'redis');
      if (typeof client.eval !== 'function') {
        logger.warn({ key }, 'Redis client missing eval; skipping lock release');
        return false;
      }
      const result = await client.eval(RELEASE_LOCK_SCRIPT, {
        keys: [key],
        arguments: [token],
      });
      const released = result === 1;
      span.setAttribute('quizball.lock_released', released);
      return released;
    }

    span.setAttribute('quizball.lock_backend', 'local');
    const lock = localLocks.get(key);
    const released = Boolean(lock && lock.token === token);
    span.setAttribute('quizball.lock_released', released);
    if (released && lock) {
      clearTimeout(lock.timeout);
      localLocks.delete(key);
      return true;
    }
    return false;
  });
}

export interface LockHeartbeat {
  /** Stop renewing the lock (call in the same finally that releases it). */
  stop: () => void;
}

/**
 * Keep a held lock alive across a long critical section by periodically
 * extending its TTL. Renews every ttlMs/3 so the lock cannot expire mid-flight
 * (which would let a second worker acquire it and duplicate the work). The
 * heartbeat is token-checked via extendLock, so it is a harmless no-op once the
 * lock is released or stolen. unref()'d so it never keeps the process alive.
 */
export function startLockHeartbeat(key: string, token: string, ttlMs: number): LockHeartbeat {
  const intervalMs = Math.max(1, Math.floor(ttlMs / 3));
  const interval = setInterval(() => {
    void extendLock(key, token, ttlMs);
  }, intervalMs);
  if (typeof interval.unref === 'function') interval.unref();
  return { stop: () => clearInterval(interval) };
}

/** Renew an existing lock's TTL, but only if the token still matches. */
export async function extendLock(key: string, token: string, ttlMs: number): Promise<boolean> {
  const client = getRedisClient();
  if (client && client.isOpen) {
    if (typeof client.eval !== 'function') return false;
    try {
      const result = await client.eval(EXTEND_LOCK_SCRIPT, {
        keys: [key],
        arguments: [token, String(ttlMs)],
      });
      return result === 1;
    } catch (error) {
      logger.warn({ error, key }, 'Failed to extend Redis lock');
      return false;
    }
  }
  const lock = localLocks.get(key);
  if (!lock || lock.token !== token) return false;
  clearTimeout(lock.timeout);
  const timeout = setTimeout(() => localLocks.delete(key), ttlMs);
  localLocks.set(key, { token, timeout });
  return true;
}
