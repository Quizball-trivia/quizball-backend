import { describe, expect, it, vi } from 'vitest';
import '../setup.js';

vi.mock('../../src/db/index.js', () => ({ sql: vi.fn(), withStatementTimeout: vi.fn() }));
const { withLocal } = await import('../../src/modules/daily-challenges/local-questions.js');

const q = (id: string, answer: string, difficulty = 'easy') => ({ id, answer, row: { difficulty } });
const keysOf = (x: { answer: string }) => [x.answer];
const ids = (list: ReadonlyArray<{ id: string }>) => list.map((x) => x.id);

describe('the country\'s own questions in a set', () => {
  it('take the place of one of their level, and of the one with the same answer before that', () => {
    const set = [q('a', 'Moss'), q('b', 'Varga', 'medium'), q('c', 'Bruck', 'hard')];
    expect(ids(withLocal(set, [q('x', 'Selik', 'medium')], { places: 1, keysOf }).dealt)).toEqual(['a', 'x', 'c']);
    expect(ids(withLocal(set, [q('x', 'Moss', 'hard')], { places: 1, keysOf }).dealt)).toEqual(['x', 'b', 'c']);
    expect(ids(withLocal(set, [q('x', 'Selik', 'medium'), q('y', 'Tarn', 'medium')], { places: 1, keysOf }).dealt)).toEqual(['a', 'x', 'c']);
    // Only the first two are played.
    expect(ids(withLocal(set, [q('x', 'Selik', 'hard')], { places: 1, among: 2 }).dealt)).toEqual(['a', 'x', 'c']);
  });

  it('never bring an answer twice, not in the set and not when any of them is taken out again', () => {
    // As it was found: X takes the place of A, then another A comes, and with X gone A would be there twice.
    const set = [q('a', 'Moss'), q('b', 'Varga'), q('c', 'Bruck')];
    const { dealt, spares } = withLocal(set, [q('x', 'Selik'), q('a2', 'Moss')], { places: 2, keysOf });
    expect([ids(dealt), spares.size]).toEqual([['x', 'b', 'c'], 1]);

    let seed = 7;
    const random = (n: number) => { seed = (seed * 16807) % 2147483647; return seed % n; };
    for (let round = 0; round < 2_000; round += 1) {
      const world = Array.from({ length: 5 }, (_, i) => q(`w${i}`, `man ${i}`, ['easy', 'medium', 'hard'][random(3)]));
      const found = Array.from({ length: 8 }, (_, i) => q(`l${i}`, `man ${random(9)}`, ['easy', 'medium', 'hard'][random(3)]));
      const places = 1 + random(4);
      const mix = withLocal(world, found, { places, keysOf });
      expect(mix.spares.size).toBeLessThanOrEqual(places);
      const own = [...mix.spares.keys()];
      for (let gone = 0; gone < 2 ** own.length; gone += 1) {
        const played = mix.dealt.map((x) => ((gone >> own.indexOf(x)) & 1 && own.includes(x) ? mix.spares.get(x)! : x));
        expect(new Set(played.map((x) => x.answer)).size, JSON.stringify([world, found])).toBe(5);
      }
    }
  });
});
