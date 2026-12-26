import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolvePassChainPlayer } from '../../src/modules/daily-challenges/pass-chain.resolve.js';
import { namesFootballer } from '../../src/modules/name-reader/accepted-answer.js';
import { nameList, readName } from '../../src/modules/name-reader/name-reader.js';
import { installTeamNames } from '../../src/modules/name-reader/name-teams.js';
import { footballerNamesOf, installFootballerNames } from '../../src/modules/footballers/footballers.names.js';
import { spellingsOf } from '../../src/modules/footballers/footballers.spellings.js';
import { buildUniverse, type UniversePlayer } from '../../src/modules/footballers/footballers.universe.js';
import { entriesOf, readDart, type Board } from '../../src/modules/darts501/darts501.rules.js';
import { buildDirectory, judge, teamNamesOf, type TenableEntity } from '../../src/modules/tenable/tenable.identify.js';
import { footballGridNameUniverse, normalizeFootballGridAnswer, resolveFootballGridAnswer } from '../../src/modules/football-grid/football-grid.answer-resolver.js';
import type { FootballGridAliasRecord } from '../../src/modules/football-grid/football-grid.types.js';

// Invented people, clubs and texts only: the repository is public.
const man = (pid: string, name: string, fame: number): UniversePlayer => ({ pid, name, game: name.split(' ').at(-1)!, fame, aliases: [] });
const ROWS = [man('star', 'Olo Brandvik', 95), man('mine', 'Olo Varnik', 45), man('dov', 'Pim Dovarel', 70), man('other', 'Teo Olo', 30), man('alone', 'Olo', 80)];
const universe = buildUniverse('rel', ROWS);
const LIST = [{ pid: 'mine', spellings: [], in_place: ['olo', 'olik'] }];
const names = footballerNamesOf(universe, null, { spellings: spellingsOf('v1', LIST) });
const plain = footballerNamesOf(universe, null, { spellings: spellingsOf('v0', [{ pid: 'dov', spellings: ['dovinho'] }]) });
const listOf = (...pids: string[]) => nameList(pids.map((pid) => ({ pid, names: [universe.player(pid)!.name] })), { people: true });
const people = (kind: 'player' | 'manager', rows: Array<[string, string, number]>) =>
  buildDirectory(kind, 'rel', rows.map(([eid, name, fame]): TenableEntity => ({ eid, name, known: name.split(' ').at(-1)!, fame, aliases: [], qualifier: null })));

describe('a text that means a footballer only in his own question', () => {
  afterEach(() => installFootballerNames(null));

  it('is him where he is listed, and nobody else called so is', () => {
    expect(readName(listOf('mine', 'dov'), 'Olo', plain).kind).toBe('first_name');
    expect(readName(listOf('mine', 'dov'), 'Olo', names)).toMatchObject({ kind: 'one', index: 0 });
    expect(readName(listOf('dov'), 'Olo', names).kind).not.toBe('one');
    for (const rival of ['star', 'other']) expect(readName(listOf('mine', rival), 'Olo', names)).not.toMatchObject({ kind: 'one', index: 0 });
  });

  it('is only the text as it stands: a slip of it is nothing, nor while it is being typed', () => {
    expect(readName(listOf('mine', 'dov'), 'olik', names)).toMatchObject({ kind: 'one', index: 0 });
    expect(readName(listOf('mine', 'dov'), 'olikk', names).kind).toBe('unknown');
    expect(readName(listOf('mine', 'dov'), 'olik', names, { typing: true }).kind).toBe('unknown');
  });

  it('spaces in the text make no first name of somebody else his', () => {
    const list = listOf('mine', 'star');
    for (const text of ['Olo', 'O lo', 'Ol o', 'o-lo']) expect(readName(list, text, names), text).not.toMatchObject({ kind: 'one', index: 0 });
    expect(readName(listOf('mine', 'dov'), 'Ol o', names)).toMatchObject({ kind: 'one', index: 0 });
  });

  it('Played for Both and Name Chain read it', () => {
    installFootballerNames(names);
    expect(universe.pickAmong('Olo', ['mine', 'dov'])).toBe('mine');
    expect(universe.pickAmong('Olo', ['dov'])).toBeNull();
    expect(universe.understood('olik')).toEqual(['mine']);
    installFootballerNames(plain);
    expect(universe.understood('olik')).toEqual([]);
    expect(universe.understood('dovinho')).toEqual(['dov']);
  });

  it('Darts scores him in the category, and reads the text as before where he is not in it', () => {
    const directory = people('player', ROWS.map((r) => [r.pid, r.name, r.fame]));
    const board = (eid: string, covered = ROWS.map((r) => r.pid)): Board => ({ directory, coverage: new Set(covered), entries: entriesOf({ entries: [{ eid, value: 20 }] }) });
    const read = (b: Board, used: string[] = []) => readDart(b, new Set(used), 501, 'olik', null);
    installFootballerNames(plain);
    expect(read(board('mine'))).toMatchObject({ free: true });
    installFootballerNames(names);
    expect(read(board('mine'))).toMatchObject({ free: false, eid: 'mine', value: 20 });
    expect(read(board('dov'))).toMatchObject({ free: true });
    expect(read(board('mine'), ['mine'])).toMatchObject({ free: true });
    expect(read(board('mine', ['dov']))).toMatchObject({ free: true });
    expect(readDart(board('mine'), new Set(), 501, 'Olo', null)).toMatchObject({ free: false, eid: 'mine', value: 20 });
  });

  it('a list takes it for a footballer and for a coach, however short', () => {
    installFootballerNames(names);
    const players = people('player', ROWS.map((r) => [r.pid, r.name, r.fame]));
    expect(judge(players, ['dov', 'mine'], new Set(), 'olo')).toMatchObject({ kind: 'right', eid: 'mine' });
    expect(judge(players, ['dov', 'mine'], new Set([1]), 'olik').kind).toBe('unknown');
    const coaches = people('manager', [['m1', 'Olo Varnik', 60], ['m2', 'Pim Dovarel', 50]]);
    expect(judge(coaches, ['m1', 'm2'], new Set(), 'olik')).toMatchObject({ kind: 'right', eid: 'm1' });
  });

  it('Tic Tac Toe takes it for the one right answer called so', () => {
    const all = [['g-star', 'Olo Brandvik'], ['g-mine', 'Olo Varnik'], ['g-dov', 'Pim Dovarel'], ['g-alone', 'Olo']].map(([playerId, nameEn]) => ({ playerId, nameEn, nameKa: null }));
    const grid = footballGridNameUniverse([new Map(all.map(({ playerId, nameEn }): [string, FootballGridAliasRecord[]] => [playerId, [{
      id: `a:${playerId}`, playerId, alias: nameEn, normalizedAlias: normalizeFootballGridAnswer(nameEn), locale: 'en', acceptancePolicy: 'exact',
    }]]))]);
    const say = (valid: string[], withNames = names, submittedText = 'Olo') => resolveFootballGridAnswer({
      submittedText, aliases: [], validPlayerIds: valid, boardPlayerIds: valid, usedPlayerIds: [], universe: grid, names: withNames,
      validPlayerNames: all.filter((p) => valid.includes(p.playerId)), boardPlayerNames: all,
      renown: new Map([['g-star', 95], ['g-mine', 45], ['g-dov', 70], ['g-alone', 80]]),
    });
    expect(say(['g-mine', 'g-dov'], plain).outcome).toBe('wrong');
    expect(say(['g-mine', 'g-dov'])).toMatchObject({ outcome: 'correct', playerId: 'g-mine' });
    expect(say(['g-dov']).outcome).toBe('wrong');
    for (const text of ['Olo', 'O lo', 'Ol o']) expect(say(['g-mine', 'g-star'], names, text).playerId, text).not.toBe('g-mine');
  });
});

describe('a slip of a club', () => {
  const club = (eid: string, name: string, aliases: string[] = []): TenableEntity => ({ eid, name, known: name, fame: 50, aliases, qualifier: null });
  const all = buildDirectory('club', 'rel', [club('ma', 'Marvenal', ['The Quills']), club('mo', 'Marvenol'), club('do', 'Dostrova'), club('qu', 'Quellhaven FC', ['Quellhavon'])]);
  const list = nameList(['Marvenal', 'Dostrova', 'Quellhaven'].map((name) => ({ names: [name] })));
  const read = (text: string) => { const r = readName(list, text, plain); return r.kind === 'one' ? r.index : null; };
  beforeEach(() => installTeamNames('club', teamNamesOf(all)[0]!));
  afterEach(() => installTeamNames('club', null));

  it('is never another real club, however near its name is', () => {
    expect(read('Marvenol')).toBeNull();
    expect(read('FC Marvenol')).toBeNull();
    installTeamNames('club', null);
    expect(read('Marvenol')).toBe(0);
  });
  it('is still that club when nobody is called so, and its own other name always is', () => {
    expect(read('Marvenla')).toBe(0);
    expect(read('Dostorva')).toBe(1);
    expect(read('Quellhavon')).toBe(2);
  });
});

describe('Pass Chain and one accepted name', () => {
  const players = [{ id: 'dov', normalized_aliases: ['pim dovarel'] }, { id: 'mine', normalized_aliases: ['olo varnik'] }];
  it('Pass Chain knows a listed spelling also of a man who does not fit the step', () => {
    const step = { links: () => false };
    expect(resolvePassChainPlayer(players, 'dovinho', step, plain).row?.id).toBe('dov');
    expect(resolvePassChainPlayer(players, 'olik', step, names).row?.id).toBe('mine');
    expect(resolvePassChainPlayer(players, 'dovinho', step, names).row).toBeNull();
    // "Olo" is all of another footballer's name.
    expect(resolvePassChainPlayer([players[0]], 'olo', step, names).row).toBeNull();
  });
  it('Pass Chain lets no list answer where it asks which one or for the surname, nor for a text too short', () => {
    const two = [{ id: 'dov', normalized_aliases: ['pim dovarel'] }, { id: 'son', normalized_aliases: ['teo dovarel'] }];
    const listed = (text: string) => footballerNamesOf(universe, null, { spellings: spellingsOf('v2', [{ pid: 'dov', spellings: [text] }]) });
    const step = { links: () => false };
    for (const [text, why] of [['tim', 'which_one'], ['pim', 'surname_needed']] as const) {
      const pool = [...two, { id: 'tk', normalized_aliases: ['tim'] }, { id: 'tl', normalized_aliases: ['tim'] }, { id: 'po', normalized_aliases: ['pim orsal'] }];
      expect(resolvePassChainPlayer(pool, text, step, plain), text).toEqual({ row: null, why });
      expect(resolvePassChainPlayer(pool, text, step, listed(text)), text).toEqual({ row: null, why });
    }
    expect(resolvePassChainPlayer(two, 'pd', step, listed('pd')).row).toBeNull();
    expect(resolvePassChainPlayer(two, 'pdv', step, listed('pdv')).row?.id).toBe('dov');
  });
  it('a man shown by his long first name is also read by the short one everybody uses, and only he is', () => {
    const long = ['Pimentel Dovarel', 'P. Dovarel', 'Dovarel'];
    expect(namesFootballer('Pim Dovarel', long, plain)).toBe(true);
    expect(namesFootballer('Olo Dovarel', long, plain)).toBe(false);
    expect(namesFootballer('Pim Dovarel', ['Rubo Dovarel'], plain)).toBe(false);
    expect(namesFootballer('Olo Brandvik', long, plain)).toBe(false);
    // His forms in other alphabets are in the release, the long Latin one is not: that is still he.
    const known = footballerNamesOf(buildUniverse('rel', [...ROWS, { ...man('fod', 'Vik Aldern', 80), aliases: ['Βικ Άλντερν', 'Вик Алдерн'] }]), null, { spellings: spellingsOf('v0', []) });
    expect(namesFootballer('Vik Aldern', ['Viktor Aldern', 'Βικ Άλντερν', 'Вик Алдерн'], known)).toBe(true);
    // A whole Latin name that is somebody's as it stands is him, not the shorter one.
    expect(namesFootballer('Olo Varnik', ['Olo Brandvik', 'Olof Varnik'], plain)).toBe(false);
  });
});
