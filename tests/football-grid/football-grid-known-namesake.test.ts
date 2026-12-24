import { describe, expect, it } from 'vitest';
import {
  LITTLE_KNOWN, footballGridNameUniverse, normalizeFootballGridAnswer, resolveFootballGridAnswer, type FootballGridPlayerNameRecord,
} from '../../src/modules/football-grid/football-grid.answer-resolver.js';
import type { FootballGridAliasRecord } from '../../src/modules/football-grid/football-grid.types.js';

// Invented footballers only: this repository is public.
const names: Record<string, FootballGridPlayerNameRecord> = {
  son: { playerId: 'son', nameEn: 'Tavo Velmor', nameKa: 'ტავო ველმორი' },
  father: { playerId: 'father', nameEn: 'Orlen Velmor', nameKa: 'ორლენ ველმორი' },
  mono: { playerId: 'mono', nameEn: 'Pelro', nameKa: null },
  monoUnknown: { playerId: 'monoUnknown', nameEn: 'Pelro', nameKa: null },
  long: { playerId: 'long', nameEn: 'Joam Pelro', nameKa: null },
};
const renown = new Map([['son', 3], ['father', 60], ['mono', LITTLE_KNOWN + 1], ['monoUnknown', LITTLE_KNOWN], ['long', 40]]);
const spellings: Array<[string, string]> = [['son', 'Velmor'], ['father', 'Velmor'], ['son', 'ველმორი'], ['father', 'ველმორი'], ['long', 'Pelro']];
const alias = ([playerId, text]: [string, string]): FootballGridAliasRecord => ({
  id: `x:${playerId}`, playerId, alias: text, normalizedAlias: normalizeFootballGridAnswer(text), locale: 'en', acceptancePolicy: 'exact' });

const resolve = (text: string, valid: string[], options: { board?: string[]; used?: string[]; known?: ReadonlyMap<string, number> | null } = {}) => {
  const board = options.board ?? valid;
  const aliases = spellings.filter(([id]) => board.includes(id)).map(alias);
  return resolveFootballGridAnswer({
    submittedText: text, aliases, validPlayerIds: valid, boardPlayerIds: board, usedPlayerIds: options.used ?? [],
    validPlayerNames: valid.map((id) => names[id]), boardPlayerNames: board.map((id) => names[id]),
    universe: footballGridNameUniverse([new Map(board.map((id) => [id, aliases.filter((one) => one.playerId === id)]))]),
    ...(options.known === null ? {} : { renown: options.known ?? renown }),
  });
};

describe('a surname several right answers share', () => {
  it('credits the best known of them, whatever their order, in every alphabet and with a slip', () => {
    for (const valid of [['son', 'father'], ['father', 'son']]) {
      for (const text of ['Velmor', 'ველმორი', 'Velmorr']) expect(resolve(text, valid), text).toMatchObject({ outcome: 'correct', playerId: 'father' });
    }
  });

  it('credits the other one when only he is right, or when his full name is typed', () => {
    expect(resolve('Velmor', ['son'], { board: ['son', 'father'] })).toMatchObject({ outcome: 'correct', playerId: 'son' });
    expect(resolve('Tavo Velmor', ['son', 'father'])).toMatchObject({ outcome: 'correct', playerId: 'son' });
  });

  it('keeps every verdict as it was: only who is credited changes', () => {
    for (const used of [[], ['son'], ['father'], ['son', 'father']]) {
      expect(resolve('Velmor', ['son', 'father'], { used }).outcome).toBe(resolve('Velmor', ['son', 'father'], { used, known: null }).outcome);
    }
    expect(resolve('Velmor', ['son', 'father'], { used: ['father'] }).outcome).toBe('ambiguous');
    expect(resolve('Velmor', ['son', 'father'], { known: null })).toMatchObject({ outcome: 'correct', playerId: 'son' });
    expect(resolve('Velmor', ['son', 'father'], { known: new Map() })).toMatchObject({ outcome: 'correct', playerId: 'son' });
  });

  it('puts a well-known footballer whose whole name it is first, never a little-known one', () => {
    expect(resolve('Pelro', ['long', 'mono'])).toMatchObject({ outcome: 'correct', playerId: 'mono' });
    expect(resolve('Pelro', ['monoUnknown', 'long'])).toMatchObject({ outcome: 'correct', playerId: 'long' });
  });
});
