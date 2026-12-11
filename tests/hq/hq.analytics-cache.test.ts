import { beforeEach, describe, expect, it, vi } from 'vitest';

const redisStore = new Map<string, string>();
let redisOpen = true;

const redisMock = {
  get isOpen() {
    return redisOpen;
  },
  get: vi.fn(async (key: string) => redisStore.get(key) ?? null),
  set: vi.fn(async (key: string, value: string, opts?: { NX?: boolean }) => {
    if (opts?.NX && redisStore.has(key)) return null;
    redisStore.set(key, value);
    return 'OK';
  }),
  del: vi.fn(async (key: string) => {
    redisStore.delete(key);
    return 1;
  }),
};

vi.mock('../../src/realtime/redis.js', () => ({
  getRedisClient: () => redisMock,
}));

import {
  clearHqAnalyticsCache,
  readThroughHqCache,
  warmHqCacheScope,
} from '../../src/modules/hq/hq.analytics-cache.js';

describe('HQ analytics 2-tier Redis SWR cache', () => {
  beforeEach(() => {
    redisStore.clear();
    clearHqAnalyticsCache();
    redisOpen = true;
    vi.clearAllMocks();
  });

  it('hydrates from L2 Redis after L1 is cleared without recomputing', async () => {
    const compute = vi.fn(async () => ({ count: 42 }));
    let t = 1_000_000;

    const first = await readThroughHqCache('players:30', compute, { now: () => t });
    expect(first).toEqual({ count: 42 });
    expect(compute).toHaveBeenCalledTimes(1);

    // Simulate replica restart (L1 cleared, L2 Redis warm)
    clearHqAnalyticsCache();
    t += 60_000; // 1 min later — still fresh (<5m)
    const second = await readThroughHqCache('players:30', compute, { now: () => t });
    expect(second).toEqual({ count: 42 });
    expect(compute).toHaveBeenCalledTimes(1);
  });

  it('serves stale same-day entry immediately while refreshing in background', async () => {
    let n = 0;
    const compute = vi.fn(async () => ({ count: ++n }));
    let t = 1_000_000;

    await readThroughHqCache('website:30', compute, { now: () => t });
    t += 6 * 60_000; // stale (>5m)
    const stale = await readThroughHqCache('website:30', compute, { now: () => t });
    expect(stale).toEqual({ count: 1 });

    // Wait a microtask for background refresh to finish
    await new Promise((r) => setTimeout(r, 20));
    const refreshed = await readThroughHqCache('website:30', compute, { now: () => t + 1000 });
    expect(refreshed).toEqual({ count: 2 });
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it('bypasses cache when fresh: true is requested and skips warming fresh scopes', async () => {
    let n = 0;
    const compute = vi.fn(async () => ({ count: ++n }));
    const now = () => 1_000_000;

    await readThroughHqCache('main', compute, { now });
    expect(await warmHqCacheScope('main', compute, now)).toBe('skipped');

    const fresh = await readThroughHqCache('main', compute, { fresh: true, now });
    expect(fresh).toEqual({ count: 2 });
  });
});
