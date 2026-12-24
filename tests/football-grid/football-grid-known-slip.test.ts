import { describe, expect, it } from 'vitest';
import {
  footballGridNameUniverse, normalizeFootballGridAnswer, resolveFootballGridAnswer, type FootballGridPlayerNameRecord,
} from '../../src/modules/football-grid/football-grid.answer-resolver.js';
import type { FootballGridAliasRecord } from '../../src/modules/football-grid/football-grid.types.js';
import { resolveInCell } from '../../src/modules/football-grid/football-grid-solo.service.js';

// Invented footballers only: this repository is public.
const names: Record<string, FootballGridPlayerNameRecord> = {
  star: { playerId: 'star', nameEn: 'Dorvo Luiz', nameKa: 'დორვო ლუიზი' },
  other: { playerId: 'other', nameEn: 'Dorva Luiz', nameKa: null },
  mono: { playerId: 'mono', nameEn: 'Tarquinhos', nameKa: null },
  spaced: { playerId: 'spaced', nameEn: 'Alix Kandro', nameKa: null },
  rival: { playerId: 'rival', nameEn: 'Dorvo Luit', nameKa: null },
  close: { playerId: 'close', nameEn: 'Dørvo Luis', nameKa: null },
  ederon: { playerId: 'ederon', nameEn: 'Edrison', nameKa: null },
};
const outside: Record<string, string> = {
  minor: 'Dorvo Luis', famous: 'Dorvo Luit', namesake: 'Dorvo Luis', kaMinor: 'დორვო ლუისი', monoMinor: 'Tarquinho', joined: 'Alixkandro',
  first: 'Wedrison', initial: 'Dorvo Ruiz', surname: 'Luis',
  folded: 'Dørvo Luis', turned: 'Luis Dorvo',
};
const baseRenown = { star: 40, other: 30, mono: 29, spaced: 28, ederon: 20, minor: 3, famous: 17, kaMinor: 7, monoMinor: 0, joined: 6 };

const universeOf = (ids: string[]) => footballGridNameUniverse([new Map(ids.map((id): [string, FootballGridAliasRecord[]] => [id, [{
  id: `a:${id}`, playerId: id, alias: outside[id], normalizedAlias: normalizeFootballGridAnswer(outside[id]), locale: 'en', acceptancePolicy: 'exact',
}]]))]);

const resolve = (text: string, input: { valid?: string[]; board?: string[]; used?: string[]; near?: string[]; aliases?: Array<[string, string]>; renown?: Record<string, number> | null; pending?: boolean; exactOnly?: boolean } = {}) => {
  const valid = input.valid ?? ['star'];
  const board = input.board ?? valid;
  const aliases = (input.aliases ?? []).map(([playerId, alias]): FootballGridAliasRecord => ({
    id: `b:${playerId}`, playerId, alias, normalizedAlias: normalizeFootballGridAnswer(alias), locale: 'en', acceptancePolicy: 'exact' }));
  const universe = universeOf(input.near ?? Object.keys(outside).filter((id) => !['namesake', 'folded', 'turned'].includes(id)));
  return resolveFootballGridAnswer({
    submittedText: text, aliases, validPlayerIds: valid, boardPlayerIds: board, usedPlayerIds: input.used ?? [],
    validPlayerNames: valid.map((id) => names[id]), boardPlayerNames: board.map((id) => names[id]),
    universe: input.pending ? { ...universe, pending: () => true } : universe,
    renown: input.renown === null ? undefined : new Map(Object.entries({ ...baseRenown, ...input.renown })), exactOnly: input.exactOnly,
  });
};

describe('a little-known footballer one letter from a much better-known right answer', () => {
  it('reads the text as a slip for the right answer', () => {
    expect(resolve('Dorvo Luis')).toMatchObject({ outcome: 'correct', playerId: 'star', aliasId: null,
      diagnostics: { reason: 'accepted', method: 'safe_typo', candidatePlayerIds: ['minor', 'star'], cellCandidateCount: 1 } });
    expect(resolve('Dorvo Luís')).toMatchObject({ outcome: 'correct', playerId: 'star' });
    expect(resolve('Tarquinho', { valid: ['mono'] })).toMatchObject({ outcome: 'correct', playerId: 'mono' });
  });

  it('in another word order, in Georgian, and where only a space differs', () => {
    expect(resolve('Luis Dorvo')).toMatchObject({ outcome: 'correct', playerId: 'star' });
    expect(resolve('დორვო ლუისი')).toMatchObject({ outcome: 'correct', playerId: 'star' });
    expect(resolve('Alixkandro', { valid: ['spaced'] })).toMatchObject({ outcome: 'correct', playerId: 'spaced' });
  });

  it('never when the footballer named is well known himself, or a namesake of his is', () => {
    expect(resolve('Dorvo Luit')).toMatchObject({ outcome: 'wrong', diagnostics: { reason: 'recognized_not_in_cell', candidatePlayerIds: ['famous'] } });
    expect(resolve('Dorvo Luis', { near: ['minor', 'namesake'], renown: { namesake: 11 } }).outcome).toBe('wrong');
    expect(resolve('Dorvo Luis', { near: ['minor', 'namesake'], renown: { namesake: 2 } }).outcome).toBe('correct');
  });

  it('never for a right answer that is little known too, or less than twice as known', () => {
    expect(resolve('Dorvo Luis', { renown: { star: 10 } }).outcome).toBe('wrong');
    expect(resolve('Dorvo Luis', { renown: { minor: 8, star: 15 } }).outcome).toBe('wrong');
    expect(resolve('Dorvo Luis', { renown: { minor: 8, star: 16 } }).outcome).toBe('correct');
  });

  it('never with another first letter, a surname alone, or two letters away', () => {
    expect(resolve('Wedrison', { valid: ['ederon'] }).outcome).toBe('wrong');
    expect(resolve('Dorvo Ruiz').outcome).toBe('wrong');
    expect(resolve('Luis').outcome).toBe('wrong');
    expect(resolve('Dorvo Luis', { valid: ['other'] }).outcome).toBe('wrong');
  });

  it('credits a listed footballer of that very name before anybody near it', () => {
    names.minor = { playerId: 'minor', nameEn: 'Dorvo Luis', nameKa: null };
    expect(resolve('Dorvo Luis', { valid: ['star', 'minor'] })).toMatchObject({ outcome: 'correct', playerId: 'minor' });
  });

  it('never when a well-known footballer has that name in another spelling or word order', () => {
    for (const other of ['folded', 'turned']) {
      expect(resolve('Dorvo Luis', { near: ['minor', other], renown: { [other]: 90 } }).outcome).toBe('wrong');
      expect(resolve('Dorvo Luis', { near: ['minor', other], renown: { [other]: 1 } }).outcome).toBe('correct');
    }
  });

  it('never when a known footballer of another square is just as near', () => {
    expect(resolve('Dorvo Luis', { board: ['star', 'rival'], near: ['minor'], renown: { rival: 60 } }).outcome).toBe('wrong');
    expect(resolve('Dorvo Luis', { board: ['star', 'rival'], near: ['minor'], renown: { rival: 2 } }).outcome).toBe('correct');
  });

  it('still when the footballer of another square shares the right answer\'s very name', () => {
    names.twin = { playerId: 'twin', nameEn: 'Dorvo Luiz', nameKa: null };
    expect(resolve('Dorvo Luis', { board: ['star', 'twin'], near: ['minor'], renown: { twin: 60 } })).toMatchObject({ outcome: 'correct', playerId: 'star' });
    expect(resolve('Dorvo Luis', { board: ['star', 'twin'], near: ['minor'], aliases: [['twin', 'Luiz Dorvo']], renown: { twin: 60 } }))
      .toMatchObject({ outcome: 'correct', playerId: 'star' });
  });

  it('never when only a published spelling of that footballer is as near, and credits nobody by such a spelling', () => {
    names.long = { playerId: 'long', nameEn: 'Dorvo Luit Santeros', nameKa: null };
    const aliases: Array<[string, string]> = [['long', 'Dorvo Luit']];
    expect(resolve('Dorvo Luis', { board: ['star', 'long'], near: ['minor'], aliases, renown: { long: 60 } }).outcome).toBe('wrong');
    expect(resolve('Dorvo Luis', { valid: ['long'], near: ['minor'], aliases, renown: { long: 60 } }).outcome).toBe('wrong');
  });

  it('takes a listed footballer of that very name in another letter, however little known', () => {
    expect(resolve('Dorvo Luis', { valid: ['star', 'close'], near: ['minor'], renown: { close: 2 } })).toMatchObject({ outcome: 'correct', playerId: 'close' });
  });

  it('takes the nearest right answer, not the best known', () => {
    expect(resolve('Dorvo Luis', { valid: ['star', 'close'], near: ['minor'], renown: { close: 15 } })).toMatchObject({ outcome: 'correct', playerId: 'close' });
  });

  it('leaves the footballer named his own reading once the right answer was played', () => {
    expect(resolve('Dorvo Luis', { used: ['star'] })).toMatchObject({ outcome: 'wrong',
      diagnostics: { reason: 'recognized_not_in_cell', candidatePlayerIds: ['minor'] } });
  });

  it('stays off without the facts, while names load, and for exact readings', () => {
    expect(resolve('Dorvo Luis', { renown: null }).outcome).toBe('wrong');
    expect(resolve('Dorvo Luis', { pending: true }).outcome).toBe('wrong');
    expect(resolve('Dorvo Luis', { exactOnly: true }).outcome).toBe('wrong');
  });

  it('works in training and daily games too', () => {
    const content = { aliases: [], validPlayerIdsByCell: new Map([[0, ['star']]]), boardPlayerIds: ['star'], boardPlayerNames: [names.star],
      namesById: new Map([['star', { ...names.star, imageUrl: null }]]), universe: universeOf(['minor']), renown: new Map(Object.entries(baseRenown)) };
    const read = (used?: string[]) => resolveInCell(content as unknown as Parameters<typeof resolveInCell>[0], 0, 'Dorvo Luis', used);
    expect(read()).toMatchObject({ outcome: 'correct', playerId: 'star' });
    expect(read(['star']).outcome).toBe('wrong');
  });
});

describe('a slip as near to a right answer as to somebody else on the board', () => {
  const read = (squareDecidesSlips: boolean) => resolveFootballGridAnswer({
    submittedText: 'Dorvo Luix', aliases: [], validPlayerIds: ['star'], boardPlayerIds: ['star', 'rival'], usedPlayerIds: [], squareDecidesSlips,
    validPlayerNames: [names.star], boardPlayerNames: [names.star, names.rival],
  });
  it('is the right answer in the daily and solo game, and ambiguous between two players', () => {
    expect(read(true)).toMatchObject({ outcome: 'correct', playerId: 'star' });
    expect(read(false)).toMatchObject({ outcome: 'ambiguous', playerId: null });
  });
});
