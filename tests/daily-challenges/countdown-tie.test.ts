import { describe, expect, it } from 'vitest';
import { readCountdown, type ShownGroup } from '../../src/modules/daily-challenges/verified/countdown.read.js';
import { buildUniverse, type UniversePlayer } from '../../src/modules/footballers/footballers.universe.js';

// Invented clubs and people only: the repository is public.
const group = (id: string, shown: string, ...accepted: string[]): ShownGroup => ({ id, shown: [shown], acceptedAnswers: [shown, ...accepted] });

describe('Countdown, two answers fit', () => {
  const clubs = [group('a', 'FC Quellmar', 'FC Quellmar'), group('b', 'RCD Vostok', 'RCD Vostok de Quellmar'), group('c', 'Oddmere')];
  const read = (text: string, groups = clubs, found: string[] = []) => readCountdown(text, groups, found, null);

  it('is the one shown by that name, typed whole or one slip off', () => {
    expect(read('quellmar')).toBe('a');
    expect(read('qellmar')).toBe('a');
    expect(read('quellmar', clubs, ['a'])).toBe('b');
  });

  it('is settled only when the reader says several fit: a name merely begun credits nobody', () => {
    expect(read('quel')).toBeNull();
    const two = [group('x', 'Bramsol'), group('y', 'Bramsolinho')];
    expect(read('brams', two)).toBeNull();
    // A word of one man's name and the first name of no other: refused by the reader, and stays refused.
    const men = [group('o', 'Orvel Santel'), group('n', 'Rumo', 'Rumo da Silva Santel'), group('z', 'Santelini')];
    expect(read('sant', men)).toBeNull();
  });

  it('is nobody when the shown names do not tell them apart', () => {
    const men = [group('o', 'Orvel', 'Orvel Tamberi'), group('r', 'Rumo', 'Rumo Tamberi'), group('n', 'Andro Tamberi')];
    expect(read('tamberi', men)).toBe('n');
    expect(read('tamberi', men, ['n'])).toBeNull();
    expect(read('tamberi', [group('p', 'Pim Tamberi'), group('q', 'Teo Tamberi')])).toBeNull();
    expect(read('quellmar', clubs.map(({ shown: _, ...rest }) => rest))).toBeNull();
  });
});

describe('a stray mark inside a word, in the chain games', () => {
  const man = (pid: string, name: string, game: string): UniversePlayer => ({ pid, name, game, fame: 60, aliases: [] });
  const universe = buildUniverse('rel', [man('z', 'Piotr Zorbelski', 'Zorbelski'), man('e', "Sam Veno'o", "Veno'o"), man('g', "N'Bolo Kanda", 'Kanda')]);

  it('is tried without it only when nothing was found', () => {
    expect(universe.understood("zorbel'ski")).toEqual(['z']);
    expect(universe.understood('zorbel,ski')).toEqual(['z']);
    expect(universe.understood('zorbel;ski')).toEqual(['z']);
    expect(universe.understood("Veno'o")).toEqual(['e']);
    expect(universe.understood("N'Bolo Kanda")).toEqual(['g']);
    expect(universe.understood('zorbel\u060cski')).toEqual(['z']);
    expect(universe.understood('zorbel\u037eski')).toEqual(['z']);
    expect(universe.understood('zorbelski, kanda')).toEqual([]);
  });
});
