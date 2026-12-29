import { expect, it } from 'vitest';
import '../setup.js';
import { finishIndex } from '../../src/core/index-build.js';
import { problemsOf, problemSteps, type QuestionContent } from '../../src/modules/sky-shot/sky-shot.library.js';
import { LOCALES } from '../../src/modules/sky-shot/sky-shot.rules.js';
import { isPlayable, promptOf } from '../../src/modules/sky-shot/sky-shot.seed.js';

const names = (text: string) => Object.fromEntries(LOCALES.map((l) => [l, text]));
const question = (answers: number) => ({
  kind: 'footballer', question: names('Name a Zorblax striker'), rule: '', open: false,
  answers: Array.from({ length: answers }, (_, i) => ({ id: `a${i}`, name: names(`Vexnor ${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + (Math.floor(i / 26) % 26))}`), alt: [], tier: i ? 1 : 0 })),
}) as unknown as QuestionContent;

it('pauses inside a question with hundreds of answers, and says the same as in one go', () => {
  const content = question(400);
  let pauses = 0;
  const steps = problemSteps('q', content);
  let step = steps.next();
  while (!step.done) { pauses += 1; step = steps.next(); }
  expect(pauses).toBeGreaterThanOrEqual(16);
  expect(step.value).toEqual([]);
  expect(problemsOf('q', content)).toEqual([]);
});

it('a question may be played when nothing is wrong with it, never otherwise', () => {
  const good = question(4);
  const long = question(4);
  long.answers[1]!.name = names('V'.repeat(70)) as never;
  const twice = question(4);
  twice.answers[2]!.alt = [twice.answers[1]!.name.en];
  const plain = question(4);
  plain.answers.forEach((a) => { a.tier = 1; });
  expect(finishIndex(problemSteps('q', long))[0]).toContain('is longer than');
  expect([good, long, twice, plain, { broken: true }, null].map((content) => isPlayable({ id: 'q', content }))).toEqual([true, false, false, false, false, false]);
  expect(promptOf({ id: 'q', content: { broken: true } })).toBeNull();
});
