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
const warmPlayersMock = vi.fn(async () => 'warmed' as const);
const warmWebsiteMock = vi.fn(async () => 'warmed' as const);
const warmMainMock = vi.fn(async () => 'warmed' as const);

vi.mock('../../src/realtime/redis.js', () => ({
  getRedisClient: () => redisMock,
}));

vi.mock('../../src/modules/analytics-board/analytics-board.service.js', () => ({
  analyticsBoardService: {
    warmStaleTiles: (shouldStop?: () => boolean) => warmStaleTilesMock(shouldStop),
  },
}));

vi.mock('../../src/modules/hq/hq.analytics.service.js', () => ({
  HQ_WARM_WINDOWS: [30, 7, 90],
  hqAnalyticsService: {
    warmPlayers: (d: number) => warmPlayersMock(d),
    warmWebsite: (d: number) => warmWebsiteMock(d),
  },
}));

vi.mock('../../src/modules/hq/hq.main-numbers.js', () => ({
  hqMainNumbers: {
    warm: () => warmMainMock(),
  },
}));

import { runAnalyticsBoardWarmup } from '../../src/modules/analytics-board/analytics-board.worker.js';

describe('analytics-board warmer worker', () => {
  beforeEach(() => {
    redisStore.clear();
    redisOpen = true;
    vi.clearAllMocks();
  });

  it('acquires the Redis cluster lease, warms HQ views and stale tiles, and releases the lease', async () => {
    await runAnalyticsBoardWarmup();

    expect(warmMainMock).toHaveBeenCalledTimes(1);
    expect(warmPlayersMock).toHaveBeenCalledTimes(3);
    expect(warmWebsiteMock).toHaveBeenCalledTimes(3);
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

    expect(warmMainMock).not.toHaveBeenCalled();
    expect(warmStaleTilesMock).not.toHaveBeenCalled();
    expect(redisMock.del).not.toHaveBeenCalled();
  });
});
