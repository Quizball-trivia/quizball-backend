import { expect, it } from 'vitest';
import { answerAgreement } from '../../src/modules/harness/harness.answer-rechecks.js';

it('rejects same-maker, missing, duplicate and failed controls, and disagreement on any spelling', () => {
  const ticket = { ids: ['e','f'], controls: ['a','b','c','d'], batch: 'test', snapshot: 'test', tries: 1 };
  const answers = [...ticket.controls, ...ticket.ids].map((id, i) => ({ id, fits: i === 1 || i === 3 ? 'no' : 'yes', who: 'Vantar', text: 'clear' }));
  const check = () => answerAgreement('gpt-test', answers, ticket, 'Vantar');
  expect(check()).toBe('agree');
  expect(answerAgreement('claude-test', answers, ticket, 'Vantar')).toBe('retry');
  expect(answerAgreement('gpt-test', [...answers, answers[0]!], ticket, 'Vantar')).toBe('retry');
  answers[5]!.who = 'Other';
  expect(check()).toBe('disagree');
  answers[0]!.fits = 'no';
  expect(check()).toBe('retry');
  answers.shift();
  expect(check()).toBe('retry');
});
