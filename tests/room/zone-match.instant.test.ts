import { describe, expect, it } from 'vitest';
import { answerCheck, answerTag } from '../../src/modules/room/games/zone-match/zone-match.answer-check.js';

describe('the instant right or wrong', () => {
  it('only the right option matches the check, and the payload never carries its index', () => {
    for (let right = 0; right < 4; right += 1) for (let n = 0; n < 200; n += 1) {
      const check = answerCheck(`made-up-${n}`, n, right);
      expect([0, 1, 2, 3].filter((i) => answerTag(check.salt, i) === check.tag)).toEqual([right]);
      expect(Object.keys(check).sort()).toEqual(['key', 'salt', 'tag']);
    }
  });

  it('is the function the web screen has (a pinned pair both suites check)', () => {
    expect([0, 1, 2, 3].map((i) => answerTag('pinned-salt', i))).toMatchInlineSnapshot(`
      [
        2250901053,
        1478020425,
        2855913458,
        885611932,
      ]
    `);
  });
});
