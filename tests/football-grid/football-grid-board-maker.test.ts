import { describe, expect, it } from 'vitest';
import '../setup.js';
import { makeCountryBoards } from '../../src/modules/football-grid/football-grid-board-maker.js';
import { clues, HOME, input, keysOf, LEAGUE, menOf, MEN, NATION } from './invented-country.js';

describe('the maker of a country’s boards', () => {
  const made = makeCountryBoards(input());

  it('makes boards about the country, each square with men people there know', () => {
    expect(made).toHaveLength(12);
    const { fame } = input();
    for (const board of made) {
      const keys = keysOf(board);
      expect(new Set(keys).size).toBe(6);
      expect(keys.filter((k) => HOME.has(k)).length).toBeGreaterThanOrEqual(3);
      expect(board.score).toBeGreaterThanOrEqual(0.55);
      let thin = 0;
      for (const [cell, known] of board.known.entries()) {
        const [a, b] = [menOf.get(board.rows[Math.floor(cell / 3)]!)!, menOf.get(board.columns[cell % 3]!)!];
        const right = [...a].filter((man) => b.has(man));
        expect(right.length).toBeGreaterThanOrEqual(3);
        if (right.length <= 5) thin += 1;
        expect(known.length).toBeGreaterThanOrEqual(2);
        for (const man of known) expect(right).toContain(man);
        expect(Math.max(...known.map((man) => fame[man]!))).toBeGreaterThanOrEqual(23);
      }
      expect(thin).toBeLessThanOrEqual(2);
    }
  });

  it('repeats itself little: at most three clues shared, none on more than a fifth, and no team-mates', () => {
    for (const [i, a] of made.entries()) for (const b of made.slice(i + 1)) expect(keysOf(a).filter((k) => keysOf(b).includes(k)).length).toBeLessThanOrEqual(3);
    const times = new Map<string, number>();
    for (const k of made.flatMap(keysOf)) times.set(k, (times.get(k) ?? 0) + 1);
    // Taken while it is under a fifth of twelve.
    for (const [key, n] of times) expect(n, key).toBeLessThanOrEqual(3);
    expect([...times.keys()].some((k) => k.startsWith('teammate:'))).toBe(false);
  });

  it('gives the same boards for the same order, and others when the country has those already', () => {
    expect(makeCountryBoards(input())).toEqual(made);
    const next = makeCountryBoards(input({ had: made.map(keysOf) }));
    for (const b of next) for (const a of made) expect(keysOf(a).filter((k) => keysOf(b).includes(k)).length).toBeLessThanOrEqual(3);
  });

  it('keeps the country’s own clues when a twin of them holds more men', () => {
    const twin = (key: string) => { const c = clues.find((x) => x.key === key)!; const more = Array.from({ length: MEN }, (_, i) => i).filter((i) => !c.men.includes(i)).slice(0, 2); return { ...c, key: `${key}-twin`, definition: `${key}-twin`, men: [...c.men, ...more] }; };
    const twins = makeCountryBoards(input({ clues: [twin(NATION), twin(LEAGUE), ...clues] }));
    expect(twins).toHaveLength(12);
    expect(twins.flatMap(keysOf).some((k) => k.endsWith('-twin'))).toBe(false);
  });

  it('never uses a clue that is on the list, and makes nothing for a country without its clue', () => {
    const never = new Set(['club:home-1', 'club:away-2']);
    expect(makeCountryBoards(input({ never })).flatMap(keysOf).some((k) => never.has(k))).toBe(false);
    expect(makeCountryBoards(input({ country: { nation: 'country:nowhere', league: null } }))).toEqual([]);
    expect(makeCountryBoards(input({ fame: new Array(MEN).fill(0) }))).toEqual([]);
  });
});
