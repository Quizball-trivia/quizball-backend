import { Assertion } from 'chai';
import { afterEach, beforeEach, expect } from 'vitest';

// Every executed facts test must execute at least one real matcher assertion.
// Vitest's built-in assertion counter increments on bare `expect(1)` even with no matcher;
// hooking Chai's Assertion.prototype.assert ensures an actual matcher (toBe, toEqual, etc.) ran.
let realMatcherCalls = 0;
const origAssert = Assertion.prototype.assert;
Assertion.prototype.assert = function (this: unknown, ...args: unknown[]) {
  realMatcherCalls += 1;
  return (origAssert as (...a: unknown[]) => unknown).apply(this, args);
};

beforeEach(() => {
  realMatcherCalls = 0;
  expect.hasAssertions();
});

afterEach(() => {
  if (realMatcherCalls === 0) {
    throw new Error('Test executed zero matcher assertions (bare expect(...) without a matcher does not count)');
  }
});
