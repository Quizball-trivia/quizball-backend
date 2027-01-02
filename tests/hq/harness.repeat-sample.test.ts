import { describe, expect, it } from 'vitest';
import { repeatsLevel, repeatsSaid } from '../../src/modules/harness/harness.repeat-sample.js';

const counted = (likelyRepeats: number, checked: number) => ({ windowDays: 7, checked, likelyRepeats, ratePct: Math.round((likelyRepeats / checked) * 1000) / 10, topPairs: [] });
const sample = (repeats: number, read = 100) => ({ week: '2099-03-09', read, repeats });

describe('what HQ says of repeats', () => {
  it('says both numbers side by side, one alone, or nothing', () => {
    expect(repeatsSaid(counted(10, 1000), sample(6))).toBe(
      '1% of new questions in 7 days (10 of 1000) look like repeats of the bank by their words; of 100 random new ones that an agent read in the week of 2099-03-09, it calls 6 a repeat of an older one (about 4 of 100 are false). The goal is under 1%');
    expect(repeatsSaid(undefined, sample(0))).toMatch(/^Of 100 random new ones .* it calls 0 a repeat/);
    expect(repeatsSaid(counted(60, 1000), null)).toBe('6% of new questions in 7 days (60 of 1000) look like repeats of the bank by their words. The goal is under 1%');
    expect(repeatsSaid(counted(3, 9), undefined)).toBeNull();
  });
  it.each([
    ['the mistakes of the reading itself are no alarm', counted(10, 1000), sample(9), null],
    ['ten of a hundred are', counted(10, 1000), sample(10), 'orange'],
    ['not of fewer than eighty', counted(10, 1000), sample(20, 79), null],
    ['fifteen are red', counted(10, 1000), sample(15), 'red'],
    ['the counter keeps its own limit', counted(50, 1000), sample(0), 'orange'],
    ['and its own red', counted(150, 1000), null, 'red'],
    ['a handful of questions is no number', counted(9, 9), null, null],
    ['nothing is known', undefined, undefined, null],
  ] as const)('%s', (_, c, s, level) => expect(repeatsLevel(c, s)).toBe(level));
});
