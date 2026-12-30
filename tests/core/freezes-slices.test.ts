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

  /** A store whose reads the test lets go one by one. */
  const held = () => {
    const state = { fingerprint: 'a', reads: [] as Array<{ kind: 'version' | 'days'; go: (failed?: boolean) => void }> };
    const read = <T>(kind: 'version' | 'days', value: () => T) => new Promise<T>((resolve, reject) => {
      const now = value();
      state.reads.push({ kind, go: (failed) => (failed ? reject(new Error('database away')) : resolve(now)) });
    });
    const store = createDailyContentStore<{ day: string; from: string }, string>(
      { fingerprint: () => read('version', () => state.fingerprint), load: () => read('days', () => [{ day: '1', from: state.fingerprint }]) },
      (row) => row.from,
      { refreshMs: 60_000, now: () => 1_000, log: quiet, label: 'test', freshness: { started: () => undefined, succeeded: () => undefined, failed: () => undefined } as never },
    );
    const next = async (failed?: boolean) => { await new Promise((done) => { setImmediate(done); }); state.reads.shift()!.go(failed); await new Promise((done) => { setImmediate(done); }); };
    const filled = async () => { const first = store.get(); await next(); await next(); await first; };
    return { state, store, next, filled };
  };

  it('gives whoever asks after a change days read after it', async () => {
    const { state, store, next } = held();
    const early = store.get();
    await next();
    state.fingerprint = 'b';
    store.invalidate();
    const late = store.get();
    await next();
    expect((await early).get('1')).toBe('a');
    await next();
    await next();
    expect((await late).get('1')).toBe('b');
  });

  it('reads twice at most when many players report the same change during a read', async () => {
    const { state, store, next, filled } = held();
    await filled();
    store.invalidate();
    const asks = [store.get()];
    await new Promise((done) => { setImmediate(done); });
    state.fingerprint = 'b';
    for (let i = 0; i < 12; i += 1) { store.invalidate(); asks.push(store.get()); }
    let reads = 0;
    for (; reads < 20; reads += 1) { await new Promise((done) => { setImmediate(done); }); if (state.reads.length === 0) break; expect(state.reads).toHaveLength(1); await next(); }
    // The check under way, then one more with its days.
    expect(reads).toBe(3);
    expect((await Promise.all(asks)).slice(1).every((days) => days.get('1') === 'b')).toBe(true);
  });

  it.each([['nothing had changed yet', false], ['the check failed', true]])('checks again after a change during a check when %s', async (_name, failed) => {
    const { state, store, next, filled } = held();
    await filled();
    store.invalidate();
    const checking = store.get();
    await new Promise((done) => { setImmediate(done); });
    state.fingerprint = 'b';
    store.invalidate();
    await next(failed);
    expect((await checking).get('1')).toBe('a');
    const after = store.get();
    await next();
    await next();
    expect((await after).get('1')).toBe('b');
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
