import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assertIndonesianReady, indonesianChoiceCollisions, indonesianTextProblem } from './indonesian-content-rules.js';

describe('Indonesian content preflight', () => {
  it('preserves scores, placeholders and question language', () => {
    assert.deepEqual(indonesianTextProblem('Who won 2–1?', 'Siapa yang menang 2-1?'), null);
    assert.deepEqual(indonesianTextProblem('Who won 2–1?', 'Siapa yang menang 1-2?'), 'scores');
    assert.ok(indonesianTextProblem('Round {number}', 'Babak {angka}'));
    assert.ok(indonesianTextProblem('Who won?', 'Who won?'));
    assert.throws(() => assertIndonesianReady(['A'], new Map()), /No rows written/);
  });
  it('allows official names and rejects unexpected scripts', () => {
    for (const name of ['World Cup Willie', 'Seoul World Cup Stadium']) {
      assert.equal(indonesianTextProblem(name, name), null);
    }
    assert.equal(indonesianTextProblem('England', 'Англия'), 'script');
  });
  it('detects duplicate choices introduced after preflight', () => {
    const cache = new Map([['England', 'Inggris'], ['Britain', 'Britania']]);
    const options = [{ en: 'England' }, { en: 'Britain' }];
    assert.deepEqual(indonesianChoiceCollisions({ options }, cache), []);
    const merged = [{ en: 'England', id: 'Inggris' }, { en: 'Britain', id: 'INGGRIS' }];
    assert.deepEqual(indonesianChoiceCollisions({ options: merged }, cache), [['England', 'Britain']]);
  });
  it('uses the id of the text node without confusing it with the choice identifier', () => {
    const payload = { options: [{ id: 'a', text: { en: 'England', id: 'Inggris' } }, { id: 'b', text: { en: 'Britain' } }] };
    assert.deepEqual(indonesianChoiceCollisions(payload, new Map([['Britain', 'INGGRIS']])), [['England', 'Britain']]);
    assert.deepEqual(indonesianChoiceCollisions(payload, new Map([['Britain', 'Britania']])), []);
    assert.deepEqual(indonesianChoiceCollisions(payload, new Map()), []);
  });
});
