import { beforeEach, describe, expect, it } from 'vitest';
import { __test, MAX_BYTES_PER_DAY, MAX_BYTES_PER_IP_PER_MINUTE as PER_IP, spendBudget } from '../../src/modules/app-telemetry/app-telemetry.budget.js';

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
});
