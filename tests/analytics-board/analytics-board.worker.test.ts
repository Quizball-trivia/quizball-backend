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

const warmStaleTilesMock = vi.fn(async () => ({ warmed: 3, skipped: 10, failed: 0 }));

vi.mock('../../src/realtime/redis.js', () => ({
  getRedisClient: () => redisMock,
}));

vi.mock('../../src/modules/analytics-board/analytics-board.service.js', () => ({
  analyticsBoardService: {
    warmStaleTiles: (shouldStop?: () => boolean) => warmStaleTilesMock(shouldStop),
  },
}));

import { runAnalyticsBoardWarmup } from '../../src/modules/analytics-board/analytics-board.worker.js';

describe('analytics-board warmer worker', () => {
  beforeEach(() => {
    redisStore.clear();
    redisOpen = true;
    vi.clearAllMocks();
  });

  it('acquires the Redis cluster lease, warms stale tiles, and releases the lease', async () => {
    await runAnalyticsBoardWarmup();

    expect(warmStaleTilesMock).toHaveBeenCalledTimes(1);
    expect(redisMock.set).toHaveBeenCalledWith(
      'analytics:board:warmer:lease:v1',
      expect.any(String),
      { NX: true, PX: 7 * 60_000 },
    );
    expect(redisMock.del).toHaveBeenCalledWith('analytics:board:warmer:lease:v1');
  });

  it('skips the sweep when another replica already holds the cluster lease', async () => {
    redisStore.set('analytics:board:warmer:lease:v1', 'other-replica');

    await runAnalyticsBoardWarmup();

    expect(warmStaleTilesMock).not.toHaveBeenCalled();
    expect(redisMock.del).not.toHaveBeenCalled();
  });
});
