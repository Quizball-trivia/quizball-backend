import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const redisStore = new Map<string, string>();
let redisOpen = true;

const redisMock = {
  get isOpen() {
    return redisOpen;
  },
  mGet: vi.fn(async (keys: string[]) => keys.map((k) => redisStore.get(k) ?? null)),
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

const readOnlyMock = vi.fn();

vi.mock('../../src/realtime/redis.js', () => ({
  getRedisClient: () => redisMock,
}));

vi.mock('../../src/modules/analytics-board/analytics-board.db.js', () => ({
  internalEmails: () => ['team@example.com'],
  readOnly: (...args: unknown[]) => readOnlyMock(...args),
}));

import { georgiaToday } from '../../src/modules/analytics-board/analytics-board.days.js';
import { analyticsBoardService, TILE_FRESH_MS } from '../../src/modules/analytics-board/analytics-board.service.js';
import { tilesBatchQuerySchema } from '../../src/modules/analytics-board/analytics-board.controller.js';

function fakeTx(rows: Record<string, unknown>[] = [{ registered_members: 42 }]) {
  const fn = async () => rows;
  const tx = Object.assign(fn, {
    unsafe: (s: string) => s,
  });
  return tx;
}

describe('analytics-board caching & batch endpoint', () => {
  beforeEach(() => {
    redisStore.clear();
    redisOpen = true;
    vi.clearAllMocks();
    analyticsBoardService._resetCacheForTest();
    readOnlyMock.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => fn(fakeTx()));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('serves L1 memory hits without touching Postgres or Redis again', async () => {
    const first = await analyticsBoardService.tile('11916540');
    const second = await analyticsBoardService.tile('11916540');

    expect(first.rows).toEqual([{ registered_members: 42 }]);
    expect(second).toEqual(first);
    expect(readOnlyMock).toHaveBeenCalledTimes(1);
    expect(redisMock.set).toHaveBeenCalledTimes(1);
    // Second call hit L1 directly without calling Redis mGet again.
    expect(redisMock.mGet).toHaveBeenCalledTimes(1);
  });

  it('hydrates a cold replica from shared Redis L2 with zero DB queries', async () => {
    const day = georgiaToday();
    const cached = {
      at: Date.now(),
      day,
      result: {
        id: '11916540',
        columns: ['registered_members'],
        rows: [{ registered_members: 99 }],
        note: null,
        computedAt: new Date().toISOString(),
      },
    };
    redisStore.set(`analytics:board:tile:v1:${day}:11916540`, JSON.stringify(cached));

    const res = await analyticsBoardService.tile('11916540');

    expect(res.rows).toEqual([{ registered_members: 99 }]);
    expect(readOnlyMock).not.toHaveBeenCalled();
  });

  it('stale-while-revalidate returns stale same-day tile immediately and refreshes in background', async () => {
    const day = georgiaToday();
    const staleAt = Date.now() - TILE_FRESH_MS - 10_000;
    redisStore.set(`analytics:board:tile:v1:${day}:11916540`, JSON.stringify({
      at: staleAt,
      day,
      result: {
        id: '11916540',
        columns: ['registered_members'],
        rows: [{ registered_members: 10 }],
        note: null,
        computedAt: new Date(staleAt).toISOString(),
      },
    }));

    readOnlyMock.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>, opts?: { priority?: string }) => {
      expect(opts?.priority).toBe('background');
      return fn(fakeTx([{ registered_members: 15 }]));
    });

    const immediate = await analyticsBoardService.tile('11916540');
    expect(immediate.rows).toEqual([{ registered_members: 10 }]);

    // Wait for background revalidation microtasks to settle.
    await vi.waitFor(() => expect(readOnlyMock).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 10));

    const afterRefresh = await analyticsBoardService.tile('11916540');
    expect(afterRefresh.rows).toEqual([{ registered_members: 15 }]);
  });

  it('does not serve yesterday cached entries after Georgia midnight', async () => {
    const yesterdayKey = 'analytics:board:tile:v1:2020-01-01:11916540';
    redisStore.set(yesterdayKey, JSON.stringify({
      at: Date.now(),
      day: '2020-01-01',
      result: { id: '11916540', columns: ['registered_members'], rows: [{ registered_members: 1 }], note: null, computedAt: new Date().toISOString() },
    }));

    const res = await analyticsBoardService.tile('11916540');
    expect(res.rows).toEqual([{ registered_members: 42 }]);
    expect(readOnlyMock).toHaveBeenCalledTimes(1);
  });

  it('previews a recent SEO result across Tbilisi midnight and prefers the current day once available', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T20:01:00Z'));
    const id = '11459126';
    const computedAt = '2026-12-10T19:58:00Z';
    const result = { id, columns: [], rows: [], note: null, computedAt };
    const put = (day: string, timestamp: string) => redisStore.set(`analytics:board:tile:v1:${day}:${id}`, JSON.stringify({
      at: Date.parse(timestamp), day, result: { ...result, computedAt: timestamp },
    }));
    put('2026-12-10', computedAt);
    const preview = () => analyticsBoardService.tilesBatch([id], { cachedOnly: true });
    expect((await preview()).tiles[id]).toMatchObject({ computedAt, note: 'Reporting through 2026-12-10 (Tbilisi).' });
    put('2026-12-11', new Date().toISOString());
    expect((await preview()).tiles[id].note).toBeNull();
    expect(readOnlyMock).not.toHaveBeenCalled();
  });

  it('tilesBatch uses one Redis mGet, partitions missing ids, and supports cachedOnly', async () => {
    const day = georgiaToday();
    redisStore.set(`analytics:board:tile:v1:${day}:11916540`, JSON.stringify({
      at: Date.now(),
      day,
      result: { id: '11916540', columns: ['registered_members'], rows: [{ registered_members: 77 }], note: null, computedAt: new Date().toISOString() },
    }));

    // cachedOnly returns cached tiles + missing unported ids, without querying Postgres for uncached live tiles.
    const preloaded = await analyticsBoardService.tilesBatch(['11916540', 'td-total-users', '999999999'], { cachedOnly: true });
    expect(Object.keys(preloaded.tiles)).toEqual(['11916540']);
    expect(preloaded.missing).toEqual(['999999999']);
    expect(preloaded.errors).toEqual({});
    expect(readOnlyMock).not.toHaveBeenCalled();
    expect(redisMock.mGet).toHaveBeenCalledTimes(1);

    // Normal batch computes only the uncached tile ('td-total-users') while serving '11916540' from L1.
    const loaded = await analyticsBoardService.tilesBatch(['11916540', 'td-total-users', '999999999']);
    expect(Object.keys(loaded.tiles).sort()).toEqual(['11916540', 'td-total-users']);
    expect(loaded.missing).toEqual(['999999999']);
    expect(readOnlyMock).toHaveBeenCalledTimes(1);
  });

  it('tilesBatch isolates per-tile compute errors so other tiles still succeed', async () => {
    let calls = 0;
    readOnlyMock.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
      calls += 1;
      if (calls === 1) throw new Error('query exploded');
      return fn(fakeTx([{ ok: true, total_users: 5 }]));
    });

    const res = await analyticsBoardService.tilesBatch(['11916540', 'td-total-users']);
    expect(res.errors['11916540']).toBe('Could not load this chart.');
    expect(res.tiles['td-total-users']?.rows).toEqual([{ ok: true, total_users: 5 }]);
  });

  it('validates tilesBatchQuerySchema cleanly', () => {
    const ok = tilesBatchQuerySchema.parse({ ids: '11916540, td-total-users', cachedOnly: '1' });
    expect(ok).toEqual({ ids: ['11916540', 'td-total-users'], cachedOnly: '1' });

    expect(() => tilesBatchQuerySchema.parse({ ids: 'not-valid!' })).toThrow();
    expect(() => tilesBatchQuerySchema.parse({ ids: '' })).toThrow();
    const tooMany = Array.from({ length: 51 }, (_, i) => String(1000 + i)).join(',');
    expect(() => tilesBatchQuerySchema.parse({ ids: tooMany })).toThrow();
  });
});
