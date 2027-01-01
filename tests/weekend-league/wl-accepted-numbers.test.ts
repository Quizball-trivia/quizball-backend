import { expect, it } from 'vitest';
import { matchesAccepted } from '../../src/modules/weekend-league/wl-live-engine.js';

it('a typed answer may be misspelt, but another number is never right', () => {
  const only = (answer: string) => ({ accepted_answers: [answer], display_answer: { ka: answer, en: answer } });
  for (const [answer, guess, ok] of [
    ['12 კლუბი', '12 კლუბო', true], ['12 კლუბი', '13 კლუბი', false], ['120 clubs', '12 clubs', false], ['1986', '1966', false],
    ['1.2', '1.2', true], ['1.2', '12', false], ['4-3', '4:3', true], ['4-3', '43', false],
    ['7400', '7,400', true], ['7400', '7 400', true], ['7400', '740', false], ['12', '１2', true], ['7 400 km', '7 400 kn', true],
  ] as const) expect(matchesAccepted(guess, only(answer)), `${guess} for ${answer}`).toBe(ok);
  const both = { accepted_answers: ['Atletico Aurora', 'Atletico Aurora 7'], display_answer: { ka: 'Atletico Aurora 7', en: 'Atletico Aurora 7' } };
  expect(['Atletico Aurora', 'Atletico Auror 7', 'Atletico Aurora 8'].map((guess) => matchesAccepted(guess, both))).toEqual([true, true, false]);
});
