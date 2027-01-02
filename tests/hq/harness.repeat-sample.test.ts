import { describe, expect, it } from 'vitest';
import { repeatsInGames, repeatsLevel, repeatsSaid, repeatsTodo } from '../../src/modules/harness/harness.repeat-sample.js';

const counted = (likelyRepeats: number, checked: number) => ({ windowDays: 7, checked, likelyRepeats, ratePct: Math.round((likelyRepeats / checked) * 1000) / 10, topPairs: [] });
const sample = (repeats: number, read = 100) => ({ week: '2099-03-09', read, repeats });

describe('what HQ says of repeats', () => {
  it('says both numbers of the games side by side, one alone, or nothing', () => {
    expect(repeatsInGames(counted(10, 1000), sample(6))).toBe(
      '1% of new questions in 7 days (10 of 1000) look like repeats of the bank by their words; of 100 random new ones that an agent read in the week of 2099-03-09, it calls 6 a repeat of an older one (about 4 of 100 are false). The goal is under 1%');
    expect(repeatsInGames(undefined, sample(0))).toMatch(/^Of 100 random new ones .* it calls 0 a repeat/);
    expect(repeatsInGames(counted(60, 1000), null)).toBe('6% of new questions in 7 days (60 of 1000) look like repeats of the bank by their words. The goal is under 1%');
    expect(repeatsInGames(counted(3, 9), undefined)).toBeNull();
  });
  it('has the quiz pages in a line of their own, and they are no alarm however many repeat', () => {
    const [c, s] = [{ ...counted(10, 1000), pages: { checked: 400, likelyRepeats: 200, ratePct: 50 } }, { ...sample(2, 90), pages: { read: 10, repeats: 9 } }];
    const [games, pages, ...more] = repeatsSaid(c, s)!.split('\n');
    expect(games).toMatch(/^In the games: 1% of new questions .* it calls 2 a repeat .* The goal is under 1%$/);
    expect(pages).toBe('On the quiz pages, which no game asks: 50% of the new ones (200 of 400) look like repeats of the bank by their words; of 10 that the agent read it calls 9 a repeat');
    expect(more).toEqual([]);
    expect(repeatsInGames(c, s)).not.toContain('quiz pages');
    expect(repeatsLevel(c, s)).toBeNull();
    expect(repeatsSaid(undefined, { ...sample(2), pages: { read: 0, repeats: 0 } })).not.toContain('quiz pages');
    expect(repeatsSaid(counted(3, 9), undefined)).toBeNull();
  });
  it('says what to do, with the pairs the agent read, else with those the counter found', () => {
    const pair = { questionId: 'a', twinId: 'b', prompt: 'Who won at Tarn?', twinPrompt: 'Which club won in Tarn?', answer: 'KV Tarn', score: 0.9, createdAt: '' };
    const count = { ...counted(60, 1000), topPairs: [pair, pair, pair, pair] };
    expect(repeatsTodo(count, { ...sample(12), pairs: [['New one?', 'Old one?']] })).toMatch(/^What to do: .*“Take out”.* For example “New one\?” repeats “Old one\?”$/);
    expect(repeatsTodo(count, sample(0)).match(/repeats “Which club won in Tarn\?”/g)).toHaveLength(3);
    expect(repeatsTodo(counted(60, 1000), null)).not.toContain('For example');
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
