import { it } from 'node:test';
import assert from 'node:assert/strict';
import { arabicWriteBudget } from './arabic-write-budget.js';

it('permits just the rehearsal transaction by default', () => {
  const old = process.exitCode;
  try {
    const allow = arabicWriteBudget([], () => false);
    assert.equal(allow(), true);
    assert.equal(allow(), false);
    assert.equal(process.exitCode, 2);
  } finally { process.exitCode = old; }
});
it('honors a stop signal even within the budget', () => {
  let stop = false;
  const allow = arabicWriteBudget(['--max-transactions=20'], () => stop);
  assert.equal(allow(), true);
  stop = true;
  assert.throws(allow, /paused/);
});
it('rejects invalid budgets', () => {
  for (const value of ['', '0', '-1', '1.2', '1001', 'NaN']) {
    assert.throws(() => arabicWriteBudget(['--max-transactions=' + value]));
  }
});
