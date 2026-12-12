import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { snapshotIds } from '../../src/modules/analytics-board/analytics-board.snapshot-ids.js';

const { config, readOnly, redis } = vi.hoisted(() => ({
  config: {
    NODE_ENV: 'staging',
    ANALYTICS_BOARD_SNAPSHOTS: 'true',
    SUPABASE_URL: 'https://example.invalid',
    SUPABASE_SERVICE_ROLE_KEY: 'test',
  },
  readOnly: vi.fn(),
  redis: vi.fn(),
}));
vi.mock('../../src/core/config.js', () => ({ config }));
vi.mock('../../src/core/logger.js', () => ({ logger: { warn: vi.fn() } }));
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: redis }));
vi.mock('../../src/modules/analytics-board/analytics-board.db.js', () => ({ internalEmails: () => [], readOnly }));

const download = vi.fn();
const id = '11459126';
const service = async () =>
  (await import('../../src/modules/analytics-board/analytics-board.service.js')).analyticsBoardService;
const payload = () => ({
  version: 1,
  computedAt: new Date().toISOString(),
  tiles: Object.fromEntries(snapshotIds.map((key) => [key, [{ day: '2026-12-12', views: 2 }]])),
});

describe('HQ snapshots', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T19:59:59Z'));
    vi.stubGlobal('fetch', download);
    config.NODE_ENV = 'staging';
    config.ANALYTICS_BOARD_SNAPSHOTS = 'true';
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('shares a single download across Refresh, preload and individual tiles with no database or Redis calls', async () => {
    const board = await service();
    download.mockResolvedValueOnce(Response.json(payload()));
    const [one, batch, preload] = await Promise.all([
      board.tile(id, true),
      board.tilesBatch(snapshotIds, { fresh: true }),
      board.tilesBatch([id], { cachedOnly: true }),
    ]);
    expect(Object.keys(batch.tiles)).toHaveLength(38);
    expect(preload.tiles[id]).toEqual(one);
    expect(one.columns).toEqual(['day', 'views']);
    expect(download).toHaveBeenCalledTimes(1);
    expect(redis).not.toHaveBeenCalled();
    expect(readOnly).not.toHaveBeenCalled();
  });

  it('looks up mixed-batch Redis keys for the new Georgia day after the download', async () => {
    const board = await service();
    const mGet = vi.fn(async (keys: string[]) => keys.map(() => null));
    redis.mockReturnValueOnce({ isOpen: true, mGet });
    const snapshot = payload();
    download.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(2_000);
      return Response.json(snapshot);
    });

    const result = await board.tilesBatch([id, '11916540'], { cachedOnly: true });
    expect(result.tiles[id].computedAt).toBe(snapshot.computedAt);
    expect(mGet).toHaveBeenCalledWith(['analytics:board:tile:v1:2026-12-13:11916540']);
    expect(readOnly).not.toHaveBeenCalled();
  });

  it('retains timestamped results through midnight on failures and rejects older snapshots', async () => {
    const board = await service();
    const first = payload();
    download.mockResolvedValueOnce(Response.json(first));
    await board.tile(id);
    for (const response of [
      new Response(null, { status: 503 }),
      Response.json({ ...payload(), tiles: {} }),
      Response.json({ ...payload(), computedAt: '2026-12-11T00:00:00Z' }),
      new Response('x'.repeat(1024 * 1024 + 1)),
    ]) {
      vi.advanceTimersByTime(360_000);
      download.mockResolvedValueOnce(response);
      const hit = await board.tile(id, true);
      expect(hit.computedAt).toBe(first.computedAt);
      expect(hit.note).toContain('Delayed. Last updated ' + first.computedAt);
    }
    vi.advanceTimersByTime(16_000);
    const restored = payload();
    download.mockResolvedValueOnce(Response.json(restored));
    expect((await board.tile(id)).computedAt).toBe(restored.computedAt);
    expect(readOnly).not.toHaveBeenCalled();
  });

  it('reports missing snapshots on cold start without falling back to Postgres', async () => {
    const board = await service();
    download.mockRejectedValueOnce(new Error('storage offline'));
    await expect(board.tile(id)).rejects.toMatchObject({ statusCode: 503 });
    const batch = await board.tilesBatch([id, 'absent'], { fresh: true });
    expect(batch.errors[id]).toBeTruthy();
    expect(batch.missing).toEqual(['absent']);
    expect(download).toHaveBeenCalledTimes(1);
    expect(readOnly).not.toHaveBeenCalled();
  });

  it('excludes snapshot tiles from the background warmer', async () => {
    const board = await service();
    const mGet = vi.fn(async (keys: string[]) => keys.map(() => null));
    redis.mockReturnValueOnce({ isOpen: true, mGet });
    await board.warmStaleTiles(() => true);
    const keys = mGet.mock.calls.flatMap(([values]) => values);
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.some((key) => snapshotIds.includes(key.split(':').at(-1)!))).toBe(false);
  });

  it('requires an explicit production flag, production provenance and complete history', async () => {
    config.NODE_ENV = 'prod';
    config.ANALYTICS_BOARD_SNAPSHOTS = 'clickhouse-prod';
    const board = await service();
    const good = { ...payload(), source: 'clickhouse-prod', fromDay: '2026-09-13' };
    for (const invalid of [payload(), { ...good, source: 'staging' }, { ...good, fromDay: '2026-12-01' }]) {
      download.mockResolvedValueOnce(Response.json(invalid));
      await expect(board.tile(id, true)).rejects.toMatchObject({ statusCode: 503 });
      vi.advanceTimersByTime(16_000);
    }
    download.mockResolvedValueOnce(Response.json(good));
    const result = await board.tilesBatch(snapshotIds, { fresh: true });
    expect(Object.keys(result.tiles)).toHaveLength(38);
    expect(result.tiles[id].note).toContain('ClickHouse.');
    expect(readOnly).not.toHaveBeenCalled();
    expect(redis).not.toHaveBeenCalled();
  });

  it('never enables the staging flag on production or unflagged staging', async () => {
    const { usesSnapshot } = await import('../../src/modules/analytics-board/analytics-board.snapshots.js');
    expect(usesSnapshot('11916540')).toBe(false);
    config.NODE_ENV = 'prod';
    expect(usesSnapshot(id)).toBe(false);
    config.NODE_ENV = 'staging';
    config.ANALYTICS_BOARD_SNAPSHOTS = 'false';
    expect(usesSnapshot(id)).toBe(false);
  });
});
