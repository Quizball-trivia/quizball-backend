import { describe, expect, it } from 'vitest';
import {
  footballGridNameUniverse, normalizeFootballGridAnswer, resolveFootballGridAnswer, type FootballGridPlayerNameRecord,
} from '../../src/modules/football-grid/football-grid.answer-resolver.js';
import type { FootballGridAliasRecord } from '../../src/modules/football-grid/football-grid.types.js';

// Invented footballers only: this repository is public.
const names: Record<string, FootballGridPlayerNameRecord> = {
  // "a" sorts first, so without the rule he would take every shared spelling.
  a: { playerId: 'a', nameEn: 'Tafinho', nameKa: null },
  b: { playerId: 'b', nameEn: 'Taphinho', nameKa: 'ტაფინიო' },
  c: { playerId: 'c', nameEn: 'Taphinho', nameKa: null },
  kaOwn: { playerId: 'kaOwn', nameEn: 'Ronvaldo', nameKa: 'რონვალდო' },
  kaVariant: { playerId: 'kaVariant', nameEn: 'Tristan Ronvaldo', nameKa: 'ტრისტან რონვალდუ' },
  nick: { playerId: 'nick', nameEn: 'Olmar Brandusco', nameKa: null },
  nickOwn: { playerId: 'nickOwn', nameEn: 'Zekinho', nameKa: null },
  long: { playerId: 'long', nameEn: 'Jonathan Velmor', nameKa: null },
  short: { playerId: 'short', nameEn: 'Jon Velmor', nameKa: null },
  tavi: { playerId: 'tavi', nameEn: 'Tavi', nameKa: null },
  tafi: { playerId: 'tafi', nameEn: 'Tafi', nameKa: null },
  full: { playerId: 'full', nameEn: 'Olmar Taphinho', nameKa: null },
  two: { playerId: 'two', nameEn: 'Tiaco Selva', nameKa: null },
  twoH: { playerId: 'twoH', nameEn: 'Thiaco Selva', nameKa: null },
};
const spellings: Array<[string, string]> = [['a', 'Taphinho'], ['b', 'Tafinho'], ['full', 'Taphinho'], ['two', 'Thiaco Selva'],
  ['kaVariant', 'რონვალდო'], ['nick', 'Zekinho'], ['long', 'Jon Velmor'], ['tavi', 'Tafi']];
const alias = ([playerId, text]: [string, string]): FootballGridAliasRecord => ({
  id: `x:${playerId}`, playerId, alias: text, normalizedAlias: normalizeFootballGridAnswer(text), locale: 'en', acceptancePolicy: playerId === 'tavi' ? 'safe_typo' : 'exact' });

const resolve = (text: string, valid: string[], options: { board?: string[]; used?: string[] } = {}) => {
  const board = options.board ?? valid;
  const aliases = spellings.filter(([id]) => board.includes(id)).map(alias);
  return resolveFootballGridAnswer({
    submittedText: text, aliases, validPlayerIds: valid, boardPlayerIds: board, usedPlayerIds: options.used ?? [],
    validPlayerNames: valid.map((id) => names[id]), boardPlayerNames: board.map((id) => names[id]),
    universe: footballGridNameUniverse([new Map(board.map((id) => [id, aliases.filter((one) => one.playerId === id)]))]),
  });
};

describe('a spelling that is one right answer\'s own name and only an extra spelling of another\'s', () => {
  it('credits the footballer whose own name was typed, whatever the order', () => {
    for (const valid of [['a', 'b'], ['b', 'a']]) {
      expect(resolve('Taphinho', valid)).toMatchObject({ outcome: 'correct', playerId: 'b' });
      expect(resolve('Tafinho', valid)).toMatchObject({ outcome: 'correct', playerId: 'a' });
      expect(resolve('TAPHINHO', valid)).toMatchObject({ outcome: 'correct', playerId: 'b' });
    }
    expect(resolve('Selva Thiaco', ['two', 'twoH'])).toMatchObject({ outcome: 'correct', playerId: 'twoH' });
  });

  it('still takes the extra spelling where only the other footballer is right', () => {
    expect(resolve('Taphinho', ['a'])).toMatchObject({ outcome: 'correct', playerId: 'a' });
    expect(resolve('Taphinho', ['a'], { board: ['a', 'b'] })).toMatchObject({ outcome: 'correct', playerId: 'a' });
    expect(resolve('Taphinho', [], { board: ['a', 'b'] }).outcome).toBe('wrong');
  });

  it('says "already used" for the one named, and leaves the other one free', () => {
    expect(resolve('Taphinho', ['a', 'b'], { used: ['b'] })).toMatchObject({ outcome: 'already_used', playerId: 'b' });
    expect(resolve('Taphinho', ['a', 'b'], { used: ['a'] })).toMatchObject({ outcome: 'correct', playerId: 'b' });
  });

  it('reads a slip the same way', () => {
    expect(resolve('Taphinhho', ['a', 'b'])).toMatchObject({ outcome: 'correct', playerId: 'b' });
    expect(resolve('Taphinhho', ['b'], { board: ['a', 'b'] })).toMatchObject({ outcome: 'correct', playerId: 'b' });
    expect(resolve('Taphinhho', ['a'], { board: ['a', 'b'] }).outcome).toBe('ambiguous');
  });

  it('changes nothing for a name both of them really have', () => {
    expect(resolve('Taphinho', ['full', 'b'])).toMatchObject({ outcome: 'correct', playerId: 'full' });
    expect(resolve('Taphinho', ['full', 'b'], { used: ['b'] }).outcome).toBe('ambiguous');
    expect(resolve('Taphinho', ['c', 'b'], { used: ['b'] }).outcome).toBe('ambiguous');
  });

  it('treats a nickname or a short first name as really his', () => {
    for (const [text, his, other] of [['Zekinho', 'nick', 'nickOwn'], ['Jon Velmor', 'long', 'short']]) {
      expect(resolve(text, [his, other])).toMatchObject({ outcome: 'correct', playerId: his });
      expect(resolve(text, [his, other], { used: [his] }).outcome).toBe('ambiguous');
      expect(resolve(text, [his, other], { used: [other] }).outcome).toBe('ambiguous');
    }
  });

  it('keeps a slip on a very short name free', () => {
    expect(resolve('Tafi', ['tavi', 'tafi'])).toMatchObject({ outcome: 'correct', playerId: 'tafi' });
    expect(resolve('Tafy', ['tavi', 'tafi']).outcome).toBe('ambiguous');
  });

  it('leaves other alphabets alone, where the same surname is written in several ways', () => {
    expect(resolve('რონვალდო', ['kaVariant', 'kaOwn'])).toMatchObject({ outcome: 'correct', playerId: 'kaVariant' });
    expect(resolve('რონვალდო', ['kaVariant', 'kaOwn'], { used: ['kaOwn'] }).outcome).toBe('ambiguous');
  });
});
