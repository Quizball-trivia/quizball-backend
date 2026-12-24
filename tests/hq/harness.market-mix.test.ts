import { describe, expect, it } from 'vitest';
import '../setup.js';

const { chancesFor, setMarketMixBodySchema } = await import('../../src/modules/harness/harness.market-mix.js');

// Invented categories: a World Cup card with ten parts, and thirty others.
const card = { id: 'cup', worldCup: 'card' as const };
const parts = Array.from({ length: 10 }, (_, i) => ({ id: `part${i}`, worldCup: 'part' as const }));
const others = Array.from({ length: 30 }, (_, i) => ({ id: `cat${i}`, worldCup: null }));
const all = [card, ...parts, ...others];
const sum = (chance: Record<string, number>, ids: string[]) => ids.reduce((n, id) => n + chance[id], 0);

describe('what a setting does to a match', () => {
  it('shows the World Cup card always, and shares the other thirteen places evenly', () => {
    const chance = chancesFor(all, () => 1, 14);
    expect(chance.cup).toBe(1);
    expect(chance.cat0).toBeCloseTo(13 / 30, 5);
    expect(chance.part0).toBeCloseTo(4 / 10, 5);
  });

  it('lets the World Cup compete once a market sees less of it, and leaves it out on never', () => {
    const less = chancesFor(all, (id) => (id === 'cup' ? 1 / 3 : 1), 14);
    expect(less.cup).toBeLessThan(less.cat0);
    expect(sum(less, ['cup', ...others.map((c) => c.id)])).toBeCloseTo(14, 3);
    const never = chancesFor(all, (id) => (id === 'cup' ? 0 : 1), 14);
    expect(never.cup).toBe(0);
    expect(never.part0).toBe(0);
  });

  it('works without a World Cup card', () => {
    expect(chancesFor(others, () => 1, 14).cat0).toBeCloseTo(14 / 30, 5);
  });
});

it('takes only levels and categories that make sense', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  expect(setMarketMixBodySchema.safeParse({ market: 'ar', categoryIds: [id], level: 'more' }).success).toBe(true);
  expect(setMarketMixBodySchema.safeParse({ market: 'ar', categoryIds: [], level: 'more' }).success).toBe(false);
  expect(setMarketMixBodySchema.safeParse({ market: 'ar', categoryIds: [id], level: 'always' }).success).toBe(false);
  expect(setMarketMixBodySchema.safeParse({ market: "a'r", categoryIds: [id], level: 'more' }).success).toBe(false);
});
