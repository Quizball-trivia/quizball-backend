import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/db/index.js', () => ({
  sql: {
    begin: async (_mode: string, fn: (tx: { unsafe: (s: string) => Promise<void> }) => Promise<unknown>) => {
      const tx = { unsafe: async () => {} };
      return fn(tx);
    },
  },
}));

import { readOnly } from '../../src/modules/analytics-board/analytics-board.db.js';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('analytics-board.db priority queue', () => {
  it('runs interactive reads ahead of queued background reads and caps background to 1 concurrent slot', async () => {
    const order: string[] = [];
    const bg1Gate = deferred();
    const int1Gate = deferred();
    const int2Gate = deferred();

    // Start 1 background + 1 interactive (fills both slots: total = 2, bg = 1).
    const bg1 = readOnly(async () => {
      order.push('bg1:start');
      await bg1Gate.promise;
      order.push('bg1:end');
      return 'bg1';
    }, { priority: 'background' });

    const int1 = readOnly(async () => {
      order.push('int1:start');
      await int1Gate.promise;
      order.push('int1:end');
      return 'int1';
    }, { priority: 'interactive' });

    await new Promise((r) => setTimeout(r, 5));

    // Queue a second background read, then a second interactive read.
    const bg2 = readOnly(async () => {
      order.push('bg2:start');
      return 'bg2';
    }, { priority: 'background' });

    const int2 = readOnly(async () => {
      order.push('int2:start');
      await int2Gate.promise;
      order.push('int2:end');
      return 'int2';
    }, { priority: 'interactive' });

    await new Promise((r) => setTimeout(r, 5));
    expect(order).toEqual(['bg1:start', 'int1:start']);

    // Releasing bg1 wakes int2 (interactive) BEFORE bg2 (background), even though bg2 queued first.
    bg1Gate.resolve();
    await new Promise((r) => setTimeout(r, 5));
    expect(order).toEqual(['bg1:start', 'int1:start', 'bg1:end', 'int2:start']);

    // Once int2 finishes, bg2 runs.
    int2Gate.resolve();
    int1Gate.resolve();
    await Promise.all([bg1, int1, int2, bg2]);
    expect(order.indexOf('int2:start')).toBeLessThan(order.indexOf('bg2:start'));
  });

  it('never runs two background reads concurrently even when the interactive slot is free', async () => {
    let activeBg = 0;
    let maxBg = 0;
    const gate = deferred();

    const a = readOnly(async () => {
      activeBg += 1;
      maxBg = Math.max(maxBg, activeBg);
      await gate.promise;
      activeBg -= 1;
    }, { priority: 'background' });

    const b = readOnly(async () => {
      activeBg += 1;
      maxBg = Math.max(maxBg, activeBg);
      activeBg -= 1;
    }, { priority: 'background' });

    await new Promise((r) => setTimeout(r, 5));
    expect(maxBg).toBe(1);
    gate.resolve();
    await Promise.all([a, b]);
    expect(maxBg).toBe(1);
  });
});
