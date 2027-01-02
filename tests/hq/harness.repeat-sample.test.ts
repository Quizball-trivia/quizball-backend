import { describe, expect, it } from 'vitest';
import { repeatsWords } from '../../src/modules/harness/harness.repeat-sample.js';

const counted = (likelyRepeats: number, checked: number) => ({ windowDays: 7, checked, likelyRepeats, ratePct: Math.round((likelyRepeats / checked) * 1000) / 10, topPairs: [] });
const sample = (repeats: number, read = 100) => ({ week: '2099-03-09', read, repeats });

describe('what HQ says of repeats', () => {
  it('says both numbers side by side, and the worse one decides', () => {
    expect(repeatsWords(counted(10, 1000), sample(6))).toEqual({
      level: 'orange', text: '1% of new questions in 7 days (10 of 1000) look like repeats of the bank by their words; of 100 random new ones that an agent read in the week of 2099-03-09, 6 repeat an older one (goal under 1%)',
    });
    expect(repeatsWords(counted(10, 1000), sample(15))?.level).toBe('red');
    expect(repeatsWords(counted(60, 1000), sample(0))?.level).toBe('orange');
  });
  it('speaks with one number alone, and is quiet when neither is worth a word', () => {
    expect(repeatsWords(undefined, sample(6))?.text).toMatch(/^Of 100 random new ones/);
    expect(repeatsWords(counted(60, 1000), null)?.text).toBe('6% of new questions in 7 days (60 of 1000) look like repeats of the bank by their words (goal under 1%)');
    for (const [c, s] of [[counted(40, 1000), sample(4)], [counted(3, 9), null], [undefined, undefined]] as const) expect(repeatsWords(c, s)).toBeNull();
  });
});
