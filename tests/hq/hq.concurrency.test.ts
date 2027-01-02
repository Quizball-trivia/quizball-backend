import { describe, expect, it } from 'vitest';
import { boundedAll, HQ_DB_CONCURRENCY } from '../../src/modules/hq/hq.concurrency.js';

describe('boundedAll', () => {
  it('keeps order, never exceeds the limit, and propagates errors', async () => {
    let inFlight = 0;
    let peak = 0;
    const job = (v: number, ms: number) => async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, ms));
      inFlight--;
      return v;
    };
    const out = await boundedAll([job(1, 8), job(2, 1), job(3, 4), job(4, 1), job(5, 2)], 2);
    expect(out).toEqual([1, 2, 3, 4, 5]);
    expect(peak).toBe(2);
    await expect(boundedAll([job(1, 1), async () => { throw new Error('boom'); }], 2)).rejects.toThrow('boom');
    expect(HQ_DB_CONCURRENCY).toBe(2);
  });
});
