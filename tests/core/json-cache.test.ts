import { beforeEach, describe, expect, it, vi } from 'vitest';

const redis = {
  isOpen: true,
  get: vi.fn(),
  set: vi.fn(),
  del: vi.fn(),
  eval: vi.fn(),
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
    // The one script there is: compare the token and delete, in one step.
    redis.eval.mockImplementation(async (_script: string, { keys, arguments: args }: { keys: string[]; arguments: string[] }) => { if (kept.get(keys[0]!) !== args[0]) return 0; kept.delete(keys[0]!); return 1; });
  });
  const once = (load: () => Promise<unknown>, waitMs = 1_000) => getOrLoadJsonOnce('dear', 60, load, { waitMs, answerMs: 50, pauseMs: 5 });

  it('while one replica works it out the others wait for what it finds', async () => {
    kept.set('dear:turn', '1');
    const loader = vi.fn();
    const waits = once(loader);
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    kept.set('dear', '{"n":7}');
    await expect(waits).resolves.toEqual({ n: 7 });
    expect(loader).not.toHaveBeenCalled();
  });

  it('works it out in its turn and gives the turn back, also when that fails; the next one takes over', async () => {
    await expect(once(async () => { throw new Error('gone'); })).rejects.toThrow('gone');
    expect([...kept.keys()]).toEqual([]);
    await expect(once(async () => 7)).resolves.toBe(7);
    expect([...kept.entries()]).toEqual([['dear', '7']]);
  });

  it('gives back only its own turn: one that ran out is another replica\'s by then', async () => {
    await expect(once(async () => { kept.set('dear:turn', 'the next one'); return 7; })).resolves.toBe(7);
    expect(kept.get('dear:turn')).toBe('the next one');
  });

  it('does not wait for ever, and without the shared cache works it out itself', async () => {
    kept.set('dear:turn', '1');
    await expect(once(vi.fn(), 20)).rejects.toThrow('in time');
    redis.isOpen = false;
    await expect(once(async () => 7, 20)).resolves.toBe(7);
  });
});

describe('a Redis that never answers', () => {
  const never = () => new Promise<never>(() => undefined);
  beforeEach(() => { vi.clearAllMocks(); redis.isOpen = true; for (const word of [redis.get, redis.set, redis.del, redis.eval]) word.mockImplementation(never); });

  it('holds nobody: each word is waited for so long and no longer, and the replica works it out itself', async () => {
    const started = performance.now();
    const loader = vi.fn(async () => { await new Promise((resolve) => { setTimeout(resolve, 20); }); return 7; });
    await expect(Promise.all([1, 2, 3].map(() => getOrLoadJsonOnce('silent', 60, loader, { waitMs: 10_000, answerMs: 40 })))).resolves.toEqual([7, 7, 7]);
    await expect(getOrLoadJson('silent', 60, loader, 40)).resolves.toBe(7);
    expect(performance.now() - started).toBeLessThan(1_500);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('that falls silent after the turn was taken: what was worked out is there all the same', async () => {
    redis.get.mockResolvedValue(null);
    redis.set.mockImplementationOnce(async () => 'OK');
    await expect(getOrLoadJsonOnce('silent', 60, async () => 7, { waitMs: 10_000, answerMs: 40 })).resolves.toBe(7);
    expect(redis.eval).toHaveBeenCalledTimes(1);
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
