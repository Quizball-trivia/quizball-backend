import { describe, expect, it } from 'vitest';
import { inSlices } from '../../src/core/index-build.js';
import { createDailyContentStore } from '../../src/modules/daily/daily.content.js';
import { diffState } from '../../src/modules/auction/v2/auction2.patch.js';

const busy = (ms: number) => { const end = performance.now() + ms; while (performance.now() < end); };
const quiet = { warn: () => undefined, error: () => undefined };

describe('long work in slices', () => {
  it('keeps the order and lets timers run in between', async () => {
    const seen: number[] = [];
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 1);
    await inSlices([1, 2, 3, 4, 5, 6], (n) => { busy(10); seen.push(n); }, 5);
    clearInterval(timer);
    expect(seen).toEqual([1, 2, 3, 4, 5, 6]);
    expect(ticks).toBeGreaterThan(2);
  });

  it('passes on what the work throws', async () => {
    await expect(inSlices([1, 2], () => { throw new Error('bad row'); })).rejects.toThrow('bad row');
  });

  it('reads the days again when they were declared old while being read', async () => {
    let started!: () => void, release!: () => void;
    const loading = new Promise<void>((done) => { started = done; });
    const gate = new Promise<void>((done) => { release = done; });
    let fingerprint = 'a';
    let loads = 0;
    const store = createDailyContentStore<{ day: string }, string>(
      { fingerprint: async () => fingerprint, load: async () => { loads += 1; started(); if (loads === 1) await gate; return [{ day: '1' }]; } },
      (row) => `${row.day}, load ${loads}`,
      { refreshMs: 60_000, now: () => 1_000, log: quiet, label: 'test', freshness: { started: () => undefined, succeeded: () => undefined, failed: () => undefined } as never },
    );
    const first = store.get();
    await loading;
    fingerprint = 'b';
    store.invalidate();
    release();
    expect((await first).get('1')).toBe('1, load 1');
    expect((await store.get()).get('1')).toBe('1, load 2');
  });
});

describe('what changed at the auction table', () => {
  it('names nested places, longer lists, new and gone keys', () => {
    const before = { a: { b: [1, { c: 2, d: 3 }], gone: 1 }, same: [1, 2], short: [1, 2, 3] };
    const after = { a: { b: [1, { c: 5, d: 3 }, 9], fresh: 7 }, same: [1, 2], short: [1] };
    expect(diffState(before, after)).toEqual([
      { path: ['a', 'gone'] },
      { path: ['a', 'b', 1, 'c'], value: 5 },
      { path: ['a', 'b', 2], value: 9 },
      { path: ['a', 'fresh'], value: 7 },
      { path: ['short'], value: [1] },
    ]);
  });
});
