import { test } from 'node:test';
import assert from 'node:assert/strict';
import { italianTextProblem, reviewedItalian } from './italian-content-rules.js';

test('preserves the winner when the unknown team is the object of the question', () => {
  const source = 'Which team did Spain defeat 4–0 in the EURO 2012 final?';
  const unclear = 'Quale squadra batté la Spagna per 4–0 nella finale degli Europei 2012?';
  const opposite = 'Which team beat Spain 4–0 in the EURO 2012 final?';
  const cache = new Map([[source, unclear], [opposite, unclear]]);
  assert.equal(italianTextProblem(source, unclear), 'ambiguous winner');
  reviewedItalian(cache, '/dev/null/nonexistent');
  assert.equal(cache.get(source), 'Contro quale squadra vinse la Spagna per 4–0 nella finale degli Europei 2012?');
  assert.equal(italianTextProblem(source, cache.get(source)!), null);
  assert.equal(cache.get(opposite), unclear);
  assert.equal(italianTextProblem(opposite, unclear), null);
});

test('flags knockout wording for manual review without assuming a victory in a single leg', () => {
  const en = 'Which club did Milan eliminate in the semi-finals?';
  const it = 'Quale club eliminò il Milan in semifinale?';
  assert.equal(italianTextProblem(en, it), 'ambiguous winner');
  assert.equal(reviewedItalian(new Map([[en, it]]), '/dev/null/nonexistent').get(en), it);
});

test('requires a clear opponent even with regional qualifiers or who/whom', () => {
  assert.equal(italianTextProblem('Which African team did Argentina beat?', 'Quale squadra africana batté l’Argentina?'), 'ambiguous winner');
  assert.equal(italianTextProblem('Who did Denmark defeat?', 'Chi sconfisse la Danimarca?'), 'ambiguous winner');
  assert.equal(italianTextProblem('Whom did Italy defeat?', 'Chi fu sconfitto dall’Italia?'), null);
  assert.equal(italianTextProblem('Who defeated Italy?', 'Chi sconfisse l’Italia?'), null);
});
