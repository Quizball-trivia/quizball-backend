import { afterEach, expect, it } from 'vitest';
import { READINESS_CAP_MS, readinessState, registerWarmup, resetReadinessGates } from '../src/core/readiness.js';

afterEach(resetReadinessGates);

it('keeps traffic on the previous deploy until all first attempts settle, within one cap', async () => {
  let complete!: () => void;
  registerWarmup('archive', new Promise<void>((resolve) => { complete = resolve; }));
  registerWarmup('other', Promise.reject(new Error('unavailable')));
  expect(readinessState(1).waiting).toEqual(['archive', 'other']);
  await Promise.resolve();
  expect(readinessState(2)).toEqual({ ready: false, waiting: ['archive'] });
  expect(readinessState(65_000).ready).toBe(false);
  expect(readinessState(READINESS_CAP_MS).ready).toBe(true);
  complete();
  await Promise.resolve();
  expect(readinessState(3).ready).toBe(true);
});
