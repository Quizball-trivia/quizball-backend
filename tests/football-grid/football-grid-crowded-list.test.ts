import { describe, expect, it } from 'vitest';
import {
  FootballGridSharedSpellings, boundedTypoDistance, footballGridNameUniverse, normalizeFootballGridAnswer, resolveFootballGridAnswer,
  type FootballGridPlayerNameRecord,
} from '../../src/modules/football-grid/football-grid.answer-resolver.js';
import type { FootballGridAliasRecord } from '../../src/modules/football-grid/football-grid.types.js';

// Invented footballers only: this repository is public.
const alias = (playerId: string, text: string): FootballGridAliasRecord =>
  ({ id: `${playerId}:${text}`, playerId, alias: text, normalizedAlias: normalizeFootballGridAnswer(text), locale: 'en', acceptancePolicy: 'exact' });
const person = (playerId: string, nameEn: string): FootballGridPlayerNameRecord => ({ playerId, nameEn, nameKa: null });

describe('a square of a list that holds everybody', () => {
  const people = [
    person('star', 'Kennat Yıldrez'), person('minor', 'Berko Yildrez'), person('late', 'Tarry Henvry'), person('first', 'Henvri Marvino'),
    person('tall', 'Virgo van Dorck'), person('small', 'Leon van Dorck'), person('named', 'Paolo Verrinho'), person('mono', 'Verrinha'),
    person('whole', 'Jarvo Strelnik'), person('twin', 'Jorvo Strelnik'), person('near', 'Dorn Scharkner'), person('far', 'Walto Schachkner'),
    person('heard', 'Vino Kombany'), person('sound', 'Biello Combany'), person('other', 'Biello Rombany'),
  ];
  const lists = new Map(people.map((one): [string, FootballGridAliasRecord[]] => [one.playerId, [alias(one.playerId, one.nameEn.split(' ').at(-1)!)]]));
  lists.get('first')!.push(alias('first', 'Henvri'));
  const renown = { star: 40, late: 50, tall: 60, named: 30, whole: 40, near: 40, heard: 40, minor: 8, first: 6, small: 5, mono: 4, twin: 3, far: 2 };
  const read = (text: string, valid: string[], options: { board?: string[]; used?: string[]; renown?: Record<string, number> } = {}) => {
    const board = options.board ?? people.map((one) => one.playerId);
    return resolveFootballGridAnswer({
      submittedText: text, aliases: board.flatMap((id) => lists.get(id)!), validPlayerIds: valid, boardPlayerIds: board, usedPlayerIds: options.used ?? [],
      boardPlayerNames: people.filter((one) => board.includes(one.playerId)), universe: footballGridNameUniverse([lists]),
      renown: new Map(Object.entries({ ...renown, ...options.renown })),
    });
  };

  it('a little-known footballer of the same surname or nickname does not stand in the way of the right answer', () => {
    expect(read('Yildrez', ['star'])).toMatchObject({ outcome: 'correct', playerId: 'star' });
    expect(read('Henvri', ['late'])).toMatchObject({ outcome: 'correct', playerId: 'late' });
    expect(read('Vandorck', ['tall'])).toMatchObject({ outcome: 'correct', playerId: 'tall' });
    expect(read('Yildrez', ['star'], { board: ['star'] })).toMatchObject({ outcome: 'correct', playerId: 'star' });
  });

  it('a well-known one still does, and so does a little-known one named in full', () => {
    expect(read('Henvri', ['late'], { renown: { first: 11 } }).outcome).toBe('wrong');
    expect(read('Vandorck', ['tall'], { renown: { small: 11 } }).outcome).toBe('ambiguous');
    expect(read('Berko Yildrez', ['star'])).toMatchObject({ outcome: 'wrong', diagnostics: { reason: 'recognized_not_in_cell', candidatePlayerIds: ['minor'] } });
    expect(read('Leon van Dorck', ['tall']).outcome).toBe('wrong');
  });

  it('a text as near to his whole name as to the right answer is the right answer', () => {
    expect(read('Jirvo Strelnik', ['whole'])).toMatchObject({ outcome: 'correct', playerId: 'whole' });
    expect(read('Jirvo Strelnik', ['whole'], { renown: { twin: 11 } }).outcome).toBe('ambiguous');
    // Nearer to him than to the right answer: his.
    expect(read('Jorvo Strelnek', ['whole']).outcome).toBe('wrong');
  });

  it('his surname as he spells it is a slip of one letter at most, the first one only where it sounds the same', () => {
    expect(boundedTypoDistance('schachkner', 'scharkner', 2)).toBe(2);
    expect(read('Schachkner', ['near']).outcome).toBe('wrong');
    expect(read('Schaxkner', ['near'])).toMatchObject({ outcome: 'correct', playerId: 'near' });
    expect(read('Combany', ['heard'])).toMatchObject({ outcome: 'correct', playerId: 'heard' });
    expect(read('Rombany', ['heard']).outcome).toBe('wrong');
  });

  it('he is credited where he is right himself, and only a used name asks for more', () => {
    expect(read('Yildrez', ['minor'])).toMatchObject({ outcome: 'correct', playerId: 'minor' });
    expect(read('Yildrez', ['star', 'minor'])).toMatchObject({ outcome: 'correct' });
    expect(read('van Dorck', ['tall', 'small'], { used: ['tall'] }).outcome).toBe('ambiguous');
    expect(read('van Dorck', ['tall'], { used: ['tall'] }).outcome).toBe('already_used');
  });
});

describe('spellings shared by boards', () => {
  // A small generator with a fixed seed: the same names and slips on every run.
  let seed = 7;
  const next = (below: number): number => { seed = (seed * 48271) % 2147483647; return seed % below; };
  const syllables = ['kar', 'vol', 'mi', 'dren', 'zu', 'pet', 'ola', 'shi', 'brek', 'ty', 'un', 'gor'];
  const word = () => Array.from({ length: 2 + next(2) }, () => syllables[next(syllables.length)]).join('');
  const people = Array.from({ length: 120 }, (_, i) => person(`p${i}`, `${word()} ${word()}`));
  const lists = new Map(people.map((one): [string, FootballGridAliasRecord[]] => [one.playerId, [alias(one.playerId, one.nameEn), alias(one.playerId, one.nameEn.split(' ')[1])]]));
  const slip = (text: string): string => {
    const at = next(text.length);
    return [text.slice(0, at) + text.slice(at + 1), `${text.slice(0, at)}x${text.slice(at + 1)}`, `${text.slice(0, at)}e${text.slice(at)}`][next(3)];
  };

  it('read every text as a board of its own does', async () => {
    const shared = new FootballGridSharedSpellings(lists);
    const outcomes = new Set<string>();
    for (let board = 0; board < 6; board += 1) {
      const names = people.filter(() => next(3) > 0);
      const ids = names.map((one) => one.playerId);
      const own = { aliases: ids.flatMap((id) => lists.get(id)!), boardPlayerNames: [...names] };
      const common = { aliases: [...own.aliases], boardPlayerNames: [...names] };
      await shared.prepare(common.aliases, common.boardPlayerNames);
      for (let i = 0; i < 60; i += 1) {
        const text = slip(slip(people[next(people.length)].nameEn.split(' ').slice(next(2)).join(' ')));
        const ask = { submittedText: text, validPlayerIds: ids.slice(0, 40), boardPlayerIds: ids, usedPlayerIds: ids.slice(0, 3) };
        const read = resolveFootballGridAnswer({ ...ask, ...common });
        expect(read).toEqual(resolveFootballGridAnswer({ ...ask, ...own }));
        outcomes.add(read.outcome);
      }
    }
    expect([...outcomes].sort()).toEqual(['already_used', 'ambiguous', 'correct', 'wrong']);
  });

  it('never miss a name within reach of the typed text', () => {
    for (let i = 0; i < 300; i += 1) {
      const [target] = [people[next(people.length)]];
      const text = slip(slip(target.nameEn));
      const key = normalizeFootballGridAnswer(text);
      const read = resolveFootballGridAnswer({ submittedText: text, aliases: [alias(target.playerId, target.nameEn)], validPlayerIds: [target.playerId],
        boardPlayerIds: [target.playerId], usedPlayerIds: [], boardPlayerNames: [] });
      expect(read.outcome, text).toBe(boundedTypoDistance(key, normalizeFootballGridAnswer(target.nameEn), 2) <= 2 ? 'correct' : 'wrong');
    }
  });

  it('take a footballer\'s new name without touching the boards before', async () => {
    const lists2 = new Map([['a', [alias('a', 'Kelvo Tarn')]]]);
    const shared = new FootballGridSharedSpellings(lists2);
    const [before, after] = [[person('a', 'Kelvo Tarn')], [person('a', 'Kelvo Umbrio')]];
    const [firstAliases, secondAliases] = [[...lists2.get('a')!], [...lists2.get('a')!]];
    await shared.prepare(firstAliases, before);
    await shared.prepare(secondAliases, after);
    const read = (aliases: FootballGridAliasRecord[], names: FootballGridPlayerNameRecord[]) => resolveFootballGridAnswer({
      submittedText: 'Umbrio', aliases, validPlayerIds: ['a'], boardPlayerIds: ['a'], usedPlayerIds: [], boardPlayerNames: names }).outcome;
    expect(read(firstAliases, before)).toBe('wrong');
    expect(read(secondAliases, after)).toBe('correct');
  });
});
