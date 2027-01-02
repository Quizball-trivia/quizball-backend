import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../../src/core/config.js';
import { footballGridNameUniverse, normalizeFootballGridAnswer, resolveFootballGridAnswer } from '../../src/modules/football-grid/football-grid.answer-resolver.js';
import type { FootballGridAliasRecord } from '../../src/modules/football-grid/football-grid.types.js';
import { footballerNamesOf } from '../../src/modules/footballers/footballers.names.js';
import { buildUniverse } from '../../src/modules/footballers/footballers.universe.js';

// Invented footballers only: this repository is public.
const MEN = [
  { id: 'quist', name: 'Bastor Quistelweiger', ka: 'ბასტორ ქვისტელვეიგერი', renown: 60, fame: 90 },
  { id: 'dorv', name: 'Philo Dorvinhas', renown: 60, fame: 90 },
  { id: 'menk', name: 'Teskar Menkulov', renown: 60, fame: 90 },
  { id: 'unsung', name: 'Ferrik Jolmundsen', renown: 4, fame: 2 },
  { id: 'outside', name: 'Arlo Dorvenhaz', renown: 60, fame: 90 },
];
const record = (playerId: string, text: string): FootballGridAliasRecord =>
  ({ id: `${playerId}:${text}`, playerId, alias: text, normalizedAlias: normalizeFootballGridAnswer(text), locale: 'en', acceptancePolicy: 'exact' });
const aliasesByPlayer = new Map(MEN.map((man) => [man.id, [man.name, man.name.split(' ')[1]!].map((text) => record(man.id, text))]));
const universe = footballGridNameUniverse([aliasesByPlayer]);
const renown = new Map(MEN.map((man) => [man.id, man.renown]));
const NAMES = footballerNamesOf(buildUniverse('nearest-on-square', MEN.map((man) => (
  { pid: `r-${man.id}`, name: man.name, game: man.name.split(' ').at(-1)!, fame: man.fame, aliases: man.ka ? [man.ka] : [] }))));
const SQUARE = ['quist', 'dorv', 'menk', 'unsung'];

const before = config.NAME_NEAREST_LISTED;
beforeEach(() => { config.NAME_NEAREST_LISTED = 'on'; });
afterEach(() => { config.NAME_NEAREST_LISTED = before; });

const type = (text: string, { valid = SQUARE, used = [] as string[], known = renown } = {}) => {
  const men = MEN.filter((man) => valid.includes(man.id));
  return resolveFootballGridAnswer({
    submittedText: text, aliases: men.flatMap((man) => aliasesByPlayer.get(man.id)!), validPlayerIds: valid, boardPlayerIds: valid, usedPlayerIds: used,
    boardPlayerNames: men.map((man) => ({ playerId: man.id, nameEn: man.name, nameKa: man.ka ?? null })), universe, renown: known, names: NAMES,
  });
};

describe('a text that is nobody\'s name, on a square', () => {
  it('means the one well-known right footballer it is nearest to', () => {
    for (const text of ['quitselwiegr', 'bsator quitselwiegr']) {
      expect(type(text), text).toMatchObject({ outcome: 'correct', playerId: 'quist', diagnostics: { method: 'safe_typo' } });
      config.NAME_NEAREST_LISTED = 'off';
      expect(type(text).outcome, text).toBe('wrong');
      config.NAME_NEAREST_LISTED = 'on';
    }
  });

  it('reads the alphabet typed', () => {
    expect(type('ქვიტსელვიეგრი')).toMatchObject({ outcome: 'correct', playerId: 'quist' });
    config.NAME_NEAREST_LISTED = 'off';
    expect(type('ქვიტსელვიეგრი').outcome).toBe('wrong');
  });

  it('says nothing in an alphabet whose names are not loaded', () => {
    expect(type('квитсельвйегер').outcome).toBe('wrong');
  });

  it('is not for half a name: here it would win a square from somebody', () => {
    for (const text of ['quistelw', 'quistelwei', 'bastor quistelwei', 'ქვისტელვეი']) expect(type(text).outcome, text).toBe('wrong');
  });

  it('is said to be used when he is', () => {
    expect(type('quitselwiegr', { used: ['quist'] }).outcome).toBe('already_used');
  });

  it('means nobody when he is not right here, or hardly known', () => {
    expect(type('quitselwiegr', { valid: ['dorv', 'menk', 'unsung', 'outside'] }).outcome).toBe('wrong');
    expect(type('feirrk jolmnudsne').outcome).toBe('wrong');
    expect(type('feirrk jolmnudsne', { known: new Map([...renown, ['unsung', 60]]) })).toMatchObject({ outcome: 'correct', playerId: 'unsung' });
    expect(type('feirrk jolmnudsne').outcome, 'the same square with the old figures again').toBe('wrong');
  });

  it('stays a footballer\'s who is not right here', () => {
    for (const text of ['Arlo Dorvenhaz', 'Dorvenhaz', 'arlo dorvenh']) expect(type(text).outcome, text).toBe('wrong');
  });

  it('leaves other texts alone', () => {
    for (const text of ['hello', 'asdfgh', 'real', 'bas']) expect(type(text).outcome, text).toBe('wrong');
  });
});
