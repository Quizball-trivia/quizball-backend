import { beforeEach, describe, expect, it, vi } from 'vitest';

const redis = {
  isOpen: true,
  get: vi.fn(),
  set: vi.fn(),
  del: vi.fn(),
};

vi.mock('../../src/realtime/redis.js', () => ({
  getRedisClient: () => redis,
}));

vi.mock('../../src/core/logger.js', () => ({
  logger: { warn: vi.fn() },
}));

import { deleteJsonCacheKeys, getOrLoadJson, getOrLoadJsonOnce } from '../../src/core/json-cache.js';

describe('getOrLoadJsonOnce', () => {
  const kept = new Map<string, string>();
  beforeEach(() => {
    vi.clearAllMocks(); kept.clear(); redis.isOpen = true;
    redis.get.mockImplementation(async (key: string) => kept.get(key) ?? null);
    redis.set.mockImplementation(async (key: string, value: string, how?: { NX?: boolean }) => { if (how?.NX && kept.has(key)) return null; kept.set(key, value); return 'OK'; });
    redis.del.mockImplementation(async (key: string) => { kept.delete(key); return 1; });
  });

  it('while one replica works it out the others wait for what it finds', async () => {
    kept.set('dear:turn', '1');
    const loader = vi.fn();
    const waits = getOrLoadJsonOnce('dear', 60, loader, 1_000, 5);
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    kept.set('dear', '{"n":7}');
    await expect(waits).resolves.toEqual({ n: 7 });
    expect(loader).not.toHaveBeenCalled();
  });

  it('works it out in its turn and gives the turn back, also when that fails; the next one takes over', async () => {
    await expect(getOrLoadJsonOnce('dear', 60, async () => { throw new Error('gone'); }, 1_000, 5)).rejects.toThrow('gone');
    expect([...kept.keys()]).toEqual([]);
    await expect(getOrLoadJsonOnce('dear', 60, async () => 7, 1_000, 5)).resolves.toBe(7);
    expect([...kept.entries()]).toEqual([['dear', '7']]);
  });

  it('does not wait for ever, and without the shared cache works it out itself', async () => {
    kept.set('dear:turn', '1');
    await expect(getOrLoadJsonOnce('dear', 60, vi.fn(), 20, 5)).rejects.toThrow('in time');
    redis.isOpen = false;
    await expect(getOrLoadJsonOnce('dear', 60, async () => 7, 20, 5)).resolves.toBe(7);
  });
});

describe('getOrLoadJson', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    redis.isOpen = true;
  });

  it('returns a Redis hit without calling the loader', async () => {
    redis.get.mockResolvedValue(JSON.stringify([{ id: 'cached' }]));
    const loader = vi.fn();

    await expect(getOrLoadJson('key:hit', 5, loader)).resolves.toEqual([{ id: 'cached' }]);
    expect(loader).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('coalesces concurrent misses and stores one shared result', async () => {
    redis.get.mockResolvedValue(null);
    redis.set.mockResolvedValue('OK');
    let release!: (value: { id: string }) => void;
    const loader = vi.fn(() => new Promise<{ id: string }>((resolve) => { release = resolve; }));

    const first = getOrLoadJson('key:miss', 30, loader);
    const second = getOrLoadJson('key:miss', 30, loader);
    await vi.waitFor(() => expect(loader).toHaveBeenCalledTimes(1));
    release({ id: 'fresh' });

    await expect(Promise.all([first, second])).resolves.toEqual([
      { id: 'fresh' },
      { id: 'fresh' },
    ]);
    expect(redis.set).toHaveBeenCalledOnce();
    expect(redis.set).toHaveBeenCalledWith('key:miss', JSON.stringify({ id: 'fresh' }), { EX: 30 });
  });

  it('falls back to the loader when Redis is unavailable', async () => {
    redis.isOpen = false;
    const loader = vi.fn().mockResolvedValue(42);

    await expect(getOrLoadJson('key:fallback', 5, loader)).resolves.toBe(42);
    expect(loader).toHaveBeenCalledOnce();
  });

  it('does not repopulate a key from a load invalidated while it was resolving', async () => {
    redis.get.mockResolvedValue(null);
    redis.del.mockResolvedValue(1);
    let release!: (value: { rank: number }) => void;
    const loader = vi.fn(() => new Promise<{ rank: number }>((resolve) => { release = resolve; }));

    const pending = getOrLoadJson('rank:global:u-racing', 300, loader);
    await vi.waitFor(() => expect(loader).toHaveBeenCalledOnce());
    await deleteJsonCacheKeys(['rank:global:u-racing']);
    release({ rank: 4 });

    await expect(pending).resolves.toEqual({ rank: 4 });
    expect(redis.set).not.toHaveBeenCalled();
  });
});
