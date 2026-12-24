import { describe, expect, it } from 'vitest';
import {
  FootballGridSharedSpellings, boundedTypoDistance, footballGridNameIndex, footballGridNameUniverse, normalizeFootballGridAnswer, resolveFootballGridAnswer,
  type FootballGridPlayerNameRecord,
} from '../../src/modules/football-grid/football-grid.answer-resolver.js';
import type { FootballGridAliasRecord } from '../../src/modules/football-grid/football-grid.types.js';

// Invented footballers only: this repository is public.
const alias = (playerId: string, text: string): FootballGridAliasRecord =>
  ({ id: `${playerId}:${text}`, playerId, alias: text, normalizedAlias: normalizeFootballGridAnswer(text), locale: 'en', acceptancePolicy: 'exact' });
const person = (playerId: string, nameEn: string): FootballGridPlayerNameRecord => ({ playerId, nameEn, nameKa: null });

describe('a square of a list that holds everybody', () => {
  const people = [
    person('star', 'Kennat Yıldrez'), person('minor', 'Berko Yildrec'), person('late', 'Tarry Henvry'), person('first', 'Henvri Marvino'),
    person('tall', 'Virgo van Dorck'), person('small', 'Leon van Dorck'), person('named', 'Paolo Verrinho'), person('mono', 'Verrinha'),
    person('whole', 'Jarvo Strelnik'), person('twin', 'Jorvo Strelnik'), person('near', 'Dorn Scharkner'), person('far', 'Walto Schachkner'),
    person('second', 'Omar Yıldrez'), person('unknown', 'Dario Fabrellin'), person('same', 'Fabio Fabrellan'),
    person('heard', 'Vino Kombany'), person('sound', 'Biello Combany'), person('other', 'Biello Rombany'),
    person('wirk', 'Leon van Wirk'), person('kick', 'Dorvo Luiz'), person('brief', 'Dorvo Ruiz'),
  ];
  const lists = new Map(people.map((one): [string, FootballGridAliasRecord[]] => [one.playerId, [alias(one.playerId, one.nameEn), alias(one.playerId, one.nameEn.split(' ').at(-1)!)]]));
  lists.get('first')!.push(alias('first', 'Henvri'));
  lists.set('wirk', [alias('wirk', 'Leon van Wirk'), alias('wirk', 'van Wirk')]);
  lists.set('birk', [alias('birk', 'Virgo van Birk'), alias('birk', 'van Birk')]);
  people.push(person('birk', 'Virgo van Birk'));
  lists.get('brief')!.push(alias('brief', 'Dorvo Ruiz Santa'));
  // The names footballers go by, as a version lists them (football_grid_judge_namesakes).
  const namesakes = footballGridNameIndex(people.map((one) => ({ playerId: one.playerId, normalized: normalizeFootballGridAnswer(one.nameEn) })));
  const renown = { star: 40, late: 50, tall: 60, named: 30, whole: 40, near: 40, heard: 40, second: 20, minor: 8, first: 6, small: 5, mono: 4, twin: 3, far: 2, birk: 40, wirk: 3, kick: 40, brief: 3 };
  const read = (text: string, valid: string[], options: { board?: string[]; used?: string[]; renown?: Record<string, number> } = {}) => {
    const board = options.board ?? people.map((one) => one.playerId).filter((id) => id !== 'second' || valid.includes(id));
    return resolveFootballGridAnswer({
      submittedText: text, aliases: board.flatMap((id) => lists.get(id)!), validPlayerIds: valid, boardPlayerIds: board, usedPlayerIds: options.used ?? [],
      boardPlayerNames: people.filter((one) => board.includes(one.playerId)), universe: footballGridNameUniverse([lists], { holders: (key) => namesakes.get(key) ?? [] }),
      renown: new Map(Object.entries({ ...renown, ...options.renown })),
    });
  };

  it('a little-known footballer of the same surname or nickname does not stand in the way of the right answer', () => {
    expect(read('Yildrec', ['star'])).toMatchObject({ outcome: 'correct', playerId: 'star' });
    expect(read('Henvri', ['late'])).toMatchObject({ outcome: 'correct', playerId: 'late' });
    expect(read('Vandorck', ['tall'])).toMatchObject({ outcome: 'correct', playerId: 'tall' });
    expect(read('Yildrec', ['star'], { board: ['star'] })).toMatchObject({ outcome: 'correct', playerId: 'star' });
  });

  it('a well-known one still does, and so does a little-known one named in full', () => {
    expect(read('Henvri', ['late'], { renown: { first: 11 } }).outcome).toBe('wrong');
    expect(read('Vandorck', ['tall'], { renown: { small: 11 } }).outcome).toBe('ambiguous');
    expect(read('Berko Yildrec', ['star'])).toMatchObject({ outcome: 'wrong', diagnostics: { reason: 'recognized_not_in_cell', candidatePlayerIds: ['minor'] } });
    expect(read('Leon van Dorck', ['tall']).outcome).toBe('wrong');
  });

  it('a misspelt name is the well-known right answer, however near an unknown one is', () => {
    expect(read('Jirvo Strelnik', ['whole'])).toMatchObject({ outcome: 'correct', playerId: 'whole' });
    expect(read('Jirvo Strelnik', ['whole'], { renown: { twin: 11 } }).outcome).toBe('ambiguous');
    expect(read('Jorvo Strelnek', ['whole'])).toMatchObject({ outcome: 'correct', playerId: 'whole' });
    expect(read('Jorvo Strelnik', ['whole'], { renown: { whole: 5 } }).outcome).toBe('wrong');
  });

  it('his surname as he spells it is a slip of one letter at most, the first one only where it sounds the same', () => {
    expect(boundedTypoDistance('schachkner', 'scharkner', 2)).toBe(2);
    expect(read('Schachkner', ['near']).outcome).toBe('wrong');
    expect(read('Schaxkner', ['near'])).toMatchObject({ outcome: 'correct', playerId: 'near' });
    expect(read('Combany', ['heard'])).toMatchObject({ outcome: 'correct', playerId: 'heard' });
    expect(read('Rombany', ['heard']).outcome).toBe('wrong');
    expect(read('van Wirk', ['birk']).outcome).toBe('wrong');
    expect(read('van Virk', ['birk']).outcome).toBe('correct');
  });

  it('the name he goes by is a whole name, also when a longer one of his is listed', () => {
    for (const board of [undefined, ['kick']]) {
      expect(read('Dorvo Ruiz', ['kick'], { board }).outcome).toBe('wrong');
      expect(read('Dorvo Ruiz', ['kick'], { board, renown: { kick: 15, brief: 8 } }).outcome).toBe('wrong');
    }
    expect(read('Dorvo Ruiz', ['brief'])).toMatchObject({ outcome: 'correct', playerId: 'brief' });
  });

  it('he is credited where he is right himself, and only a used name asks for more', () => {
    expect(read('Yildrec', ['minor'])).toMatchObject({ outcome: 'correct', playerId: 'minor' });
    expect(read('Yildrez', ['star', 'minor'])).toMatchObject({ outcome: 'correct' });
    expect(read('van Dorck', ['tall', 'small'], { used: ['tall'] }).outcome).toBe('ambiguous');
    expect(read('van Dorck', ['tall'], { used: ['tall'] }).outcome).toBe('already_used');
  });

  it('a right answer of that surname already played never costs the turn', () => {
    // Written as the unknown one writes it: the first reading knows only him.
    expect(read('Yildrec', ['star', 'second'], { used: ['star'] })).toMatchObject({ outcome: 'ambiguous', diagnostics: { reason: 'multiple_cell_candidates' } });
    expect(read('Yildrec', ['star'], { used: ['star'] }).outcome).toBe('already_used');
    expect(read('Yildrec', ['star', 'second'])).toMatchObject({ outcome: 'correct', playerId: 'star' });
  });

  it('one unknown footballer is never taken for another, and a one-word name is a whole name', () => {
    expect(read('Fabrellan', ['unknown']).outcome).toBe('wrong');
    expect(read('Fabrellan', ['unknown'], { renown: { unknown: 11 } })).toMatchObject({ outcome: 'correct', playerId: 'unknown' });
    expect(read('Verrinha', ['named']).outcome).toBe('wrong');
  });

  it('reads the same whether the namesake is on the board or only on the list', () => {
    for (const text of ['Yildrec', 'van Dorck', 'Vandorck', 'Henvri', 'Leon van Dorck', 'Combany', 'Verrinha', 'van Wirk', 'Dorvo Ruiz']) {
      for (const right of ['star', 'tall', 'late', 'heard', 'named', 'birk', 'kick']) {
        expect(read(text, [right], { board: [right] }).outcome, `${text} for ${right}`).toBe(read(text, [right]).outcome);
      }
    }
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
