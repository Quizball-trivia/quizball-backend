import '../setup.js';
import { expect, test, vi } from 'vitest';

vi.mock('../../src/db/index.js', () => ({ sql: Object.assign(async () => [], { json: (v: unknown) => v }) }));
const { DAY_LOCALES, filled } = await import('../../src/modules/harness/harness.days.languages.js');

// Invented clubs only.
const every = (s: string) => Object.fromEntries(DAY_LOCALES.map((l) => [l, s]));
const goal = (ka: string, more = {}) => ({ club: { en: 'Lunara', es: 'Lunara', ka, ...more } });

test('a stored part with an old broken word still gets the languages it lacks', () => {
  const told: string[] = [];
  const out = filled('minuto', goal('ლუნaრა'), { club: { ...every('Lunara') } }, told);
  expect(out).toEqual({ club: { ...every('Lunara'), ka: 'ლუნaრა' } });
  expect(told).toEqual([]);
});

test('a broken word an older worker left in the finished translation is not copied in, and is named', () => {
  const told: string[] = [];
  expect(filled('minuto', goal('ლუნარა'), { club: { ...every('Lunara'), el: 'Λουνaρα' } }, told)).toBeNull();
  expect(told).toEqual(['el Λουνaρα']);
});
