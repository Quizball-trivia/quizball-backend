import { expect } from 'vitest';

/**
 * The work was done in steps: no stretch (ms) holds most of it. Says so on a slow machine too, where every step takes
 * longer; done in one go, the longest stretch is the whole work and this fails.
 */
export function expectSliced(stretches: readonly number[]): void {
  const total = stretches.reduce((sum, ms) => sum + ms, 0);
  expect(Math.max(...stretches)).toBeLessThan(Math.max(20, total * 0.7));
}
