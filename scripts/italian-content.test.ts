import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertItalianReady, italianChoiceCollisions, italianTextProblem } from './italian-content-rules.js';
import { criterionLabelIt } from './italian-criterion-labels.js';

test('flags untranslated prompts, changed results, years, currencies, placeholders and markup', () => {
  assert.equal(italianTextProblem('Who scored?', 'Who scored?'), 'English copied');
  assert.equal(italianTextProblem('Won 3-1', 'Vittoria per 1-3'), 'score or season');
  assert.equal(italianTextProblem('Serie A 2024', 'Serie A 2025'), 'numbers');
  assert.equal(italianTextProblem('£15m', '15 milioni di €'), 'placeholders or currency');
  assert.equal(italianTextProblem('Rank {rank}', 'Posizione {score}'), 'placeholders or currency');
  assert.equal(italianTextProblem('Score <b>{n}</b>', 'Punti {n}'), 'placeholders or currency');
  assert.equal(italianTextProblem('Champions League', 'Чемпионская лига'), 'script');
});
test('Italian sports idioms, proper names, punctuation and word order', () => {
  assert.equal(italianTextProblem('Francesco Totti', 'Francesco Totti'), null);
  assert.equal(italianTextProblem('Round of 16 in 2024', 'Ottavi nel 2024'), null);
  assert.equal(italianTextProblem('Round-of-16 match', 'Partita degli ottavi'), null);
  assert.equal(italianTextProblem('Round-of-16 match', 'Partita dei quarti'), 'round');
  assert.equal(italianTextProblem('In the 1500s', 'Nel XVI secolo'), null);
  assert.equal(italianTextProblem('In the 16th century', 'Nel XV secolo'), 'numbers');
  assert.equal(italianTextProblem('Starting XI in 2005', 'Gli 11 titolari nel 2005'), null);
  assert.equal(italianTextProblem('Rugby league', 'Rugby a 13'), null);
  assert.equal(italianTextProblem('I was born in the 1980s.', 'Sono nato negli anni ’80.'), null);
  assert.equal(italianTextProblem('Victory 3–1 in 2024', 'Nel 2024, vittoria 3-1'), null);
});
test('a person and a country with the same name are independent', () => {
  assert.equal(criterionLabelIt('manager', 'England'), 'England');
  assert.equal(criterionLabelIt('country', 'England'), 'Inghilterra');
  assert.equal(criterionLabelIt('club', 'AC Milan'), 'Milan');
  assert.equal(criterionLabelIt('teammate', 'Club teammate of A. B.'), 'Compagno di club di A. B.');
  assert.equal(criterionLabelIt('teammate', 'Played with A. B.'), 'Ha giocato con A. B.');
  assert.equal(criterionLabelIt('trophy_award', 'UEFA Europa League winner'), 'Vincitore dell’Europa League');
  assert.throws(() => criterionLabelIt('trophy_award', 'Unknown winner'));
});

test('preflight rejects an incomplete cache or dropped year before any write', () => {
  const en = 'The 2010 tournament';
  assert.throws(() => assertItalianReady([en], new Map()), /1 missing/);
  assert.throws(() => assertItalianReady([en], new Map([[en, 'Il torneo']])), /1 require review/);
  assert.doesNotThrow(() => assertItalianReady([en], new Map([[en, 'Il torneo del 2010']])));
  assert.equal(italianTextProblem('£1m', '1 milione di sterline'), null);
  assert.equal(italianTextProblem('£16.5 million', '16,5 milioni di sterline'), null);
  assert.equal(italianTextProblem('27 million euros', '27 milioni di euro'), null);
});

test('different choices cannot collapse to the same Italian answer', () => {
  const first = { en: 'Holland', it: 'Paesi Bassi' }, second = { en: 'Netherlands' };
  const cache = new Map([[second.en, 'PAESI  BASSI']]);
  const expected = [['Holland', 'Netherlands']];
  assert.deepEqual(italianChoiceCollisions({ options: [{ text: first }, { text: second }] }, cache), expected);
  assert.deepEqual(italianChoiceCollisions({ options: [first, second] }, cache), expected);
  assert.deepEqual(italianChoiceCollisions({ items: [{ label: first }, { label: second }] }, cache), expected);
  assert.deepEqual(italianChoiceCollisions({ answer_groups: [{ display: first }, { display: second }] }, cache), expected);
  assert.deepEqual(italianChoiceCollisions({ matchups: [{ left_name: first, right_name: second }] }, cache), expected);
  assert.deepEqual(italianChoiceCollisions({ matchups: [{ left_name: first }, { right_name: second }] }, cache), []);
  assert.deepEqual(italianChoiceCollisions({ options: [{ text: first }, { text: first }] }, cache), []);
});

test('distinguishes first and second legs without losing season or round digits', () => {
  const a = 'Europa League 2022/23 Semi-Finals 1st Leg';
  const b = a.replace('1st', '2nd');
  const first = 'Europa League 2022/23, semifinali, andata';
  const second = 'Ritorno delle semifinali di Europa League 2022/23';
  assert.equal(italianTextProblem(a, first), null);
  assert.equal(italianTextProblem(b, second), null);
  assert.equal(italianTextProblem(a, second), 'leg');
  assert.equal(italianTextProblem(b, first), 'leg');
  assert.equal(italianTextProblem(a, first + ' e ritorno'), 'leg');
  assert.equal(italianTextProblem(a, first.replace('2022', '2021')), 'numbers');
});
