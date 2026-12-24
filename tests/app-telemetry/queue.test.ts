import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const store = vi.hoisted(() => ({ calls: [] as { seq: number }[][], written: [] as number[], error: null as unknown, running: 0, most: 0, gate: null as Promise<void> | null }));
vi.mock('../../src/modules/app-telemetry/app-telemetry.store.js', () => ({
  TelemetryWriteTimeout: class extends Error {},
  storeBatches: async (batches: { seq: number }[]) => {
    store.calls.push(batches);
    store.running += 1;
    store.most = Math.max(store.most, store.running);
    try {
      await store.gate;
      const error = typeof store.error === 'function' ? store.error(batches) : store.error;
      if (error) throw error;
      store.written.push(...batches.map((b) => b.seq));
    } finally {
      store.running -= 1;
    }
  },
}));

import { __test, enqueueBatch, flushAppTelemetry, queueHasRoom, stopAppTelemetry, storeUrgently } from '../../src/modules/app-telemetry/app-telemetry.queue.js';
import type { BatchRow } from '../../src/modules/app-telemetry/app-telemetry.rows.js';

const row = (seq: number, bytes = 100, session = `s${seq}`) => ({ seq, bytes, steps: [], problems: [], session: { id: session } }) as unknown as BatchRow;
const down = () => Object.assign(new Error('db down'), { code: 'CONNECTION_CLOSED' });
const seqs = () => store.calls.map((c) => c.map((b) => b.seq));

beforeEach(() => {
  vi.useFakeTimers();
  __test.reset();
  Object.assign(store, { calls: [], written: [], error: null, running: 0, most: 0, gate: null });
});
afterEach(() => {
  vi.useRealTimers();
  __test.reset();
});

describe('app telemetry queue', () => {
  it('writes many batches with one call, a little later', async () => {
    for (let i = 0; i < 5; i += 1) enqueueBatch(row(i));
    expect(store.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(__test.limits.FLUSH_MS);
    expect(seqs()).toEqual([[0, 1, 2, 3, 4]]);
    expect([__test.size(), __test.bytes()]).toEqual([0, 0]);
  });

  it('refuses a batch when it is full, by count and by size', () => {
    expect(() => enqueueBatch(row(0, __test.limits.MAX_BYTES + 1))).toThrow(expect.objectContaining({ statusCode: 503 }));
    for (let i = 0; i < __test.limits.MAX_BATCHES; i += 1) enqueueBatch(row(i));
    expect(queueHasRoom(1)).toBe(false);
    expect(() => enqueueBatch(row(1))).toThrow(expect.objectContaining({ statusCode: 503 }));
  });

  it('never writes twice at a time, however many phones crash at once', async () => {
    let open = () => {};
    store.gate = new Promise((resolve) => { open = resolve; });
    for (let i = 0; i < 120; i += 1) enqueueBatch(row(i));
    void flushAppTelemetry();
    const crashes = Array.from({ length: 30 }, (_, i) => storeUrgently(row(1000 + i)));
    void flushAppTelemetry();
    await vi.advanceTimersByTimeAsync(100);
    expect(store.calls).toHaveLength(1);
    open();
    await Promise.all(crashes);
    await flushAppTelemetry();
    expect(store.most).toBe(1);
    expect(store.calls.every((c) => c.length <= __test.limits.MAX_BATCHES_PER_WRITE)).toBe(true);
    // The write under way ends, then the crashes go before everybody else.
    expect(seqs()[1]!.slice(0, 30)).toEqual(Array.from({ length: 30 }, (_, i) => 1000 + i));
    expect(__test.size()).toBe(0);
  });

  it('writes what waits of the same session together with its crash', async () => {
    enqueueBatch(row(7, 100, 'other'));
    enqueueBatch(row(0, 100, 'mine'));
    enqueueBatch(row(1, 100, 'mine'));
    await storeUrgently(row(2, 100, 'mine'));
    expect(seqs()[0]!.slice(0, 3)).toEqual([0, 1, 2]);
  });

  it('tells a waiting phone to come back after three seconds', async () => {
    let open = () => {};
    store.gate = new Promise((resolve) => { open = resolve; });
    enqueueBatch(row(0));
    void flushAppTelemetry();
    const answer = expect(storeUrgently(row(1))).rejects.toMatchObject({ statusCode: 503 });
    await vi.advanceTimersByTimeAsync(__test.limits.URGENT_WAIT_MS);
    await answer;
    expect(__test.size()).toBe(1);
    open();
    await flushAppTelemetry();
    // What the phone was told to send again is not written behind its back.
    expect(seqs()).toEqual([[0]]);
  });

  it('keeps what could not be written and tries again after growing pauses', async () => {
    store.error = down();
    enqueueBatch(row(1));
    for (const pause of [3, 3, 6, 12, 24, 48, 60, 60]) {
      const before = store.calls.length;
      await vi.advanceTimersByTimeAsync(pause * 1000 - 10);
      expect(store.calls).toHaveLength(before);
      await vi.advanceTimersByTimeAsync(10);
      expect(store.calls).toHaveLength(before + 1);
    }
    expect([__test.size(), __test.bytes()]).toEqual([1, 100]);
    // Nobody waits for an answer that cannot come in time.
    await expect(storeUrgently(row(2))).rejects.toMatchObject({ statusCode: 503 });
    store.error = null;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(__test.size()).toBe(0);
  });

  it('a failed crash report goes back to the phone, its queued neighbours stay', async () => {
    store.error = down();
    enqueueBatch(row(0, 100, 'mine'));
    await expect(storeUrgently(row(1, 100, 'mine'))).rejects.toMatchObject({ statusCode: 503 });
    expect(__test.size()).toBe(1);
  });

  it('drops only the batch the database will never take', async () => {
    store.error = (batches: { seq: number }[]) => (batches.some((b) => b.seq === 1) ? Object.assign(new Error('bad'), { code: '22P05' }) : null);
    const answers = [0, 1, 2].map((i) => storeUrgently(row(i)).then(() => 204, (e: { statusCode: number }) => e.statusCode));
    expect(await Promise.all(answers)).toEqual([204, 400, 204]);
    expect(__test.size()).toBe(0);
  });

  it('gives up only the batch that always runs out of time', async () => {
    const late = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    store.error = (batches: { seq: number }[]) => (batches.some((b) => b.seq === 1) ? late : null);
    for (let i = 0; i < 4; i += 1) enqueueBatch(row(i));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    // Twice together, then everybody alone and the one in trouble last.
    expect(seqs().slice(0, 7)).toEqual([[0, 1, 2, 3], [0, 1, 2, 3], [0], [1], [2], [3], [1]]);
    // With nothing else to write it may as well be the database, so it stays; it goes once others are written and it is not.
    expect(__test.size()).toBe(1);
    enqueueBatch(row(5));
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect([__test.size(), __test.bytes()]).toEqual([0, 0]);
    expect(store.written).toEqual([0, 2, 3, 5]);
  });

  it('loses nothing while the whole database is slow for minutes', async () => {
    store.error = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    enqueueBatch(row(0));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    for (let i = 1; i < 300; i += 1) {
      enqueueBatch(row(i));
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(__test.size()).toBe(300);
    store.error = null;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(__test.size()).toBe(0);
    expect(new Set(store.written).size).toBe(300);
    expect(store.written).toHaveLength(300);
  });

  it('empties itself at shutdown, also during a pause, and takes nothing after', async () => {
    store.error = down();
    enqueueBatch(row(1));
    await flushAppTelemetry();
    store.error = null;
    await stopAppTelemetry();
    expect([store.calls.length, __test.size()]).toEqual([2, 0]);
    expect(() => enqueueBatch(row(2))).toThrow();
  });
});
