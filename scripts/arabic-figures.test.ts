import { test } from 'node:test';
import assert from 'node:assert/strict';
import { arabicTextProblem as problem } from './arabic-content-rules.js';

test('allows the Arabic dual and named football rounds without invented digits', () => {
  assert.equal(problem('I scored 2 goals in Ligue 1 in 2023.', 'سجلت هدفين في الدوري الفرنسي عام 2023.'), null);
  assert.equal(problem('2nd leg 3-1', 'الإياب 3-1'), null);
  assert.equal(problem('1st leg 3-1', 'الإياب 3-1'), 'numbers');
  assert.equal(problem('2 goals in 2 seasons', 'هدفان في موسم واحد'), 'numbers');
  assert.equal(problem('2 goals in Ligue 1 in 2023', 'هدفان في الدوري الفرنسي عام 2024'), 'numbers');
  assert.equal(problem('2 goals in a 2-1 win', 'هدفان في الفوز 1-2'), 'scores');
  assert.equal(problem('2 goals', 'هدف واحد'), 'numbers');
});
