import { beforeEach, describe, expect, it } from 'vitest';
import { __test, MAX_BYTES_PER_DAY, maxDiskBytes, noteDiskUse, MAX_BYTES_PER_IP_PER_DAY as IP_DAY, MAX_BYTES_PER_IP_PER_MINUTE as PER_IP, refundBudget, spendBudget } from '../../src/modules/app-telemetry/app-telemetry.budget.js';

const NOON = Date.UTC(2031, 0, 2, 12);

describe('telemetry budget', () => {
  beforeEach(() => { __test.reset(); });

  it('stops one address for the rest of the minute, and nobody else', () => {
    expect(spendBudget('a', PER_IP, false, NOON)).toBe(true);
    expect(spendBudget('a', 1, true, NOON + 1000)).toBe(false);
    expect(spendBudget('b', 1, false, NOON + 1000)).toBe(true);
    expect(spendBudget('a', 1, false, NOON + 60_000)).toBe(true);
  });

  it('keeps room for crashes when the day is used up, and starts again the next day', () => {
    for (let sent = 0, i = 0; sent < MAX_BYTES_PER_DAY; sent += PER_IP, i += 1) spendBudget(`ip${i}`, PER_IP, false, NOON);
    expect(spendBudget('new', 1, false, NOON)).toBe(false);
    expect(spendBudget('new', 1, true, NOON)).toBe(true);
    expect(spendBudget('new', 1, false, NOON + 86_400_000)).toBe(true);
  });

  it('takes only crashes when the tables are too big, and in the end nothing', () => {
    const taken = () => [false, true].map((fatal) => spendBudget('a', 1, fatal, NOON));
    noteDiskUse(maxDiskBytes());
    expect(taken()).toEqual([true, true]);
    noteDiskUse(maxDiskBytes() + 1);
    expect(taken()).toEqual([false, true]);
    noteDiskUse(maxDiskBytes() * 2);
    expect(taken()).toEqual([false, false]);
    noteDiskUse(0);
    expect(taken()).toEqual([true, true]);
  });

  it('gives one address a share of the day, and gives back what was not kept', () => {
    let sent = 0;
    for (let m = 0; spendBudget('a', PER_IP, false, NOON + m * 60_000); m += 1) sent += PER_IP;
    expect(sent).toBeLessThanOrEqual(IP_DAY);
    const later = NOON + 3_600_000;
    expect(spendBudget('a', PER_IP, false, later)).toBe(false);
    expect(spendBudget('b', PER_IP, false, later)).toBe(true);
    refundBudget('a', PER_IP, later);
    expect(spendBudget('a', PER_IP, false, later)).toBe(true);
    // What was spent yesterday is not given back today.
    const next = later + 86_400_000;
    for (let m = 0; spendBudget('a', PER_IP, false, next + m * 60_000); m += 1);
    refundBudget('a', PER_IP, later);
    expect(spendBudget('a', PER_IP, false, next + 3_600_000)).toBe(false);
  });
});
