import { describe, expect, it, vi } from 'vitest';
import { steadyCache, ttlCache } from '../../src/modules/hq/hq.cache.js';

describe('ttlCache', () => {
  it('shares one computation between concurrent callers and reuses it until the TTL', async () => {
    let t = 0;
    const cache = ttlCache<string, number>(1000, () => t);
    const compute = vi.fn(async () => 42);
    const [a, b] = await Promise.all([cache.get('k', compute), cache.get('k', compute)]);
    expect([a, b]).toEqual([42, 42]);
    expect(compute).toHaveBeenCalledTimes(1);
    t = 999;
    await cache.get('k', compute);
    expect(compute).toHaveBeenCalledTimes(1);
    t = 1000;
    await cache.get('k', compute);
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it('does not cache failures', async () => {
    const cache = ttlCache<string, number>(1000);
    await expect(cache.get('k', async () => { throw new Error('db down'); })).rejects.toThrow('db down');
    expect(await cache.get('k', async () => 7)).toBe(7);
  });

  it('a computation started before clear() never repopulates the cache or drops a newer one', async () => {
    const c = ttlCache<string, number>(60_000);
    let release!: (v: number) => void;
    const slow = c.get('k', () => new Promise<number>((r) => { release = r; }));
    c.clear();
    let calls = 0;
    const fresh = c.get('k', async () => { calls++; return 2; });
    release(1);
    expect(await slow).toBe(1);
    expect(await fresh).toBe(2);
    expect(await c.get('k', async () => { calls++; return 3; })).toBe(2);
    expect(calls).toBe(1);
  });

  it('does not keep a result the caller rejects, and still shares one running computation', async () => {
    const cache = ttlCache<string, string>(1000, () => 0, (v) => v !== 'error');
    const compute = vi.fn().mockResolvedValueOnce('error').mockResolvedValueOnce('ok');
    expect(await Promise.all([cache.get('k', compute), cache.get('k', compute)])).toEqual(['error', 'error']);
    expect(await cache.get('k', compute)).toBe('ok');
    expect(await cache.get('k', compute)).toBe('ok');
    expect(compute).toHaveBeenCalledTimes(2);
  });
});

describe('steadyCache', () => {
  const down = async () => { throw new Error('db down'); };
  it('does not repeat a failed read for a while, and gives the last good answer marked old', async () => {
    let t = 0;
    const cache = steadyCache<number>(1000, 60, () => t);
    const read = vi.fn(async () => 1);
    expect(await cache.get(read)).toEqual({ at: 0, value: 1, old: false });
    t = 1000;
    const bad = vi.fn(down);
    expect(await Promise.all([cache.get(bad), cache.get(bad)])).toEqual([{ at: 0, value: 1, old: true }, { at: 0, value: 1, old: true }]);
    t = 1059;
    expect(await cache.get(bad)).toMatchObject({ value: 1, old: true });
    expect(bad).toHaveBeenCalledTimes(1);
    t = 1060;
    expect(await cache.get(async () => 2)).toEqual({ at: 1060, value: 2, old: false });
  });

  it('without a good answer it throws, and does not ask again at once either', async () => {
    let t = 0;
    const cache = steadyCache<number>(1000, 60, () => t);
    const bad = vi.fn(down);
    await expect(cache.get(bad)).rejects.toThrow('db down');
    await expect(cache.get(bad)).rejects.toThrow('db down');
    expect(bad).toHaveBeenCalledTimes(1);
    t = 60;
    expect(await cache.get(async () => 3)).toMatchObject({ value: 3, old: false });
  });
});
