import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  countdownMatch,
  countdownMatchV2,
  fuzzyMatchesAnswer,
  fuzzyMatchesAnswerV2,
  matchAnswerV2,
} from '../../src/realtime/possession-answer-matching.js';
import type { MatchQuestionEvaluation } from '../../src/modules/matches/matches.service.js';

interface FixtureCase {
  note: string;
  guess: string;
  accepted: string[];
  legacy: boolean;
  v2: boolean;
}
interface CountdownFixtureCase {
  note: string;
  guess: string;
  groups: Array<{ id: string; display: Record<string, string>; accepted: string[] }>;
  legacy: string | null;
  v2: string | null;
}
const fixtures = JSON.parse(
  readFileSync(resolve(__dirname, 'fixtures/answer-matching-fixtures.json'), 'utf8'),
) as { cases: FixtureCase[]; countdownCases: CountdownFixtureCase[] };

const countdownEvaluation = (
  groups: CountdownFixtureCase['groups'],
): Extract<MatchQuestionEvaluation, { kind: 'countdown' }> => ({
  kind: 'countdown',
  answerGroups: groups.map((group) => ({
    id: group.id,
    display: group.display,
    acceptedAnswers: group.accepted,
  })),
}) as Extract<MatchQuestionEvaluation, { kind: 'countdown' }>;

describe('answer matcher conformance fixtures', () => {
  for (const fixture of fixtures.cases) {
    it(`${fixture.note}: "${fixture.guess}"`, () => {
      expect(fuzzyMatchesAnswer(fixture.guess, fixture.accepted), 'legacy verdict').toBe(fixture.legacy);
      expect(fuzzyMatchesAnswerV2(fixture.guess, fixture.accepted), 'v2 verdict').toBe(fixture.v2);
    });
  }

  for (const fixture of fixtures.countdownCases) {
    it(`countdown — ${fixture.note}: "${fixture.guess}"`, () => {
      const evaluation = countdownEvaluation(fixture.groups);
      const legacy = countdownMatch(evaluation, fixture.guess, new Set());
      const v2 = countdownMatchV2(evaluation, fixture.guess, new Set());
      expect(legacy?.id ?? null, 'legacy group').toBe(fixture.legacy);
      expect(v2?.id ?? null, 'v2 group').toBe(fixture.v2);
    });
  }
});

describe('matchAnswerV2 structured result', () => {
  it('spaceless matches contiguous token spans only, never different names', () => {
    expect(fuzzyMatchesAnswerV2('დიმარია', ['დიმიტრი მარიანი'])).toBe(false);
    expect(fuzzyMatchesAnswerV2('vandijk', ['Virgil van Dijk'])).toBe(true); // joined surname span
    expect(fuzzyMatchesAnswerV2('virgildijk', ['Virgil van Dijk'])).toBe(false); // non-contiguous join
    expect(fuzzyMatchesAnswerV2('van dijk', ['vandijk'])).toBe(true);
  });
});

describe('review-driven guards', () => {
  it('compound particle phrases cannot whole-word match', () => {
    expect(fuzzyMatchesAnswerV2('de la', ['David de la Fuente'])).toBe(false);
    expect(fuzzyMatchesAnswerV2('van der', ['Rafael van der Vaart'])).toBe(false);
    expect(fuzzyMatchesAnswerV2('van der vaart', ['Rafael van der Vaart'])).toBe(true);
  });

  it('countdown: exact in one group + spaceless in another is ambiguous', () => {
    const evaluation = countdownEvaluation([
      { id: 'g1', display: { en: 'A' }, accepted: ['vandijk'] },
      { id: 'g2', display: { en: 'B' }, accepted: ['Virgil van Dijk'] },
    ]);
    expect(countdownMatchV2(evaluation, 'vandijk', new Set())).toBeNull();
  });
});

describe('deep-reasoner-driven guards', () => {
  it('2-letter real surnames are accepted (stoplist-only gate, no length floor)', () => {
    expect(fuzzyMatchesAnswerV2('ba', ['Demba Ba'])).toBe(true);
    expect(fuzzyMatchesAnswerV2('ბა', ['დემბა ბა'])).toBe(true);
    expect(fuzzyMatchesAnswerV2('ze', ['Ze Roberto'])).toBe(true);
  });

  it('typo path cannot leak particles back in', () => {
    expect(fuzzyMatchesAnswerV2('derr', ['Rafael van der Vaart'])).toBe(false);
  });

  it('rank preference: spaceless in one accepted answer beats wholeWord in another', () => {
    // Pins V2_KIND_RANK: spaceless (an exact-equivalence match) outranks a
    // whole-word token match found in a different accepted answer.
    const result = matchAnswerV2('დიმარია', ['დიმარია მეორეხელი', 'ანხელ დი მარია']);
    expect(result?.kind).toBe('spaceless');
    expect(result?.matchedAnswer).toBe('ანხელ დი მარია');
    const wholeWordOnly = matchAnswerV2('დიმარია', ['დიმარია მეორეხელი']);
    expect(wholeWordOnly?.kind).toBe('wholeWord');
  });
});
