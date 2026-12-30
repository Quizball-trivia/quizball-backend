import { describe, expect, it } from 'vitest';
import '../setup.js';

const { sayDays } = await import('../../src/modules/sky-shot/sky-shot.service.js');

describe('what HQ hears of the days Sky Shot keeps ahead', () => {
  it('says what was added, how many are there, and what the rest needs', () => {
    expect(sayDays({ built: 0, left: 0, missing: 0 }, 30)).toBe('All 30 days ahead are ready');
    expect(sayDays({ built: 1, left: 3, missing: 0 }, 30)).toBe('Added 1 day. All 30 days ahead are ready');
    expect(sayDays({ built: 12, left: 2, missing: 4 }, 30)).toBe('Added 12 days. 26 of 30 days ahead are ready. Ready questions still missing for 4 days: 26');
    expect(sayDays({ built: 0, left: 6, missing: 1 }, 30)).toBe('29 of 30 days ahead are ready. Ready questions still missing for 1 day: 1');
  });
});
