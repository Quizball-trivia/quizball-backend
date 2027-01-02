import { expect, it } from 'vitest';
import { answerAgreement } from '../../src/modules/harness/harness.answer-rechecks.js';

it('rejects same-maker, missing, duplicate and failed controls, and disagreement on any spelling', async () => {
  const ticket = { ids: ['e','f'], controls: ['a','b','c','d'], batch: 'test', snapshot: 'test', tries: 1 };
  const answers = [...ticket.controls, ...ticket.ids].map((id, i) => ({ id, fits: i === 1 || i === 3 ? 'no' : 'yes', who: 'Vantar', text: 'clear' }));
  const check = () => answerAgreement('gpt-test', answers, ticket, 'Vántar');
  expect(await check()).toBe('agree');
  expect(await answerAgreement('claude-test', answers, ticket, 'Vantar')).toBe('retry');
  expect(await answerAgreement('gpt-test', [...answers, answers[0]!], ticket, 'Vantar')).toBe('retry');
  answers[5]!.who = 'Other';
  expect(await check()).toBe('disagree');
  answers[0]!.fits = 'no';
  expect(await check()).toBe('retry');
  answers.shift();
  expect(await check()).toBe('retry');
});

it('folds accents and asks the game about extra names without merging namesakes', async () => {
  const ticket = { ids: ['e'], controls: ['a','b','c','d'], batch: 'test', snapshot: 'test', tries: 1 };
  const check = (who: string) => answerAgreement('gpt-test', [...ticket.controls, 'e'].map((id, i) => ({
    id, fits: i === 1 || i === 3 ? 'no' : 'yes', who, text: 'clear',
  })), ticket, 'Mílo Vøss', {
    judge: (name) => ({ verdict: 'accepted', means: name === 'Rilo Voss' ? 'person-two' : 'person-one', note: '' }),
  });
  expect(await check('Milo Voss')).toBe('agree');
  expect(await check('Milo Tavo Voss')).toBe('agree');
  expect(await check('Rilo Voss')).toBe('disagree');
});
