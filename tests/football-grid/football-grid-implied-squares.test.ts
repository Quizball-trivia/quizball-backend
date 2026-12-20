import { describe, expect, it } from 'vitest';
import '../setup.js';
import { impliedSquare, impliedSquares, type SquareCriterion } from '../../src/modules/football-grid/football-grid-implied-squares.js';

// Invented clubs and people; the title and league keys are the game's own condition codes.
const criterion = (key: string, members = 100): SquareCriterion => ({ key, family: key.split(':')[0].replace('trophy', 'trophy_award'), members });

describe('pointless squares', () => {
  it('a league title against its own league is one, whatever the data holds, on either axis', () => {
    const title = criterion('trophy:la-liga-title', 5);
    const league = criterion('league:la-liga', 5);
    expect(impliedSquare(title, league, 1)).toBe('rule');
    expect(impliedSquare(league, title, 1)).toBe('rule');
    expect(impliedSquare(title, criterion('league:serie-a'), 2)).toBeNull();
  });

  it('a club whose players nearly all meet the other condition is one; a small or mixed one is not', () => {
    const league = criterion('league:lumen', 900);
    expect(impliedSquare(criterion('club:lumen-athletic', 100), league, 90)).toBe('measured');
    expect(impliedSquare(criterion('club:lumen-athletic', 100), league, 89)).toBeNull();
    expect(impliedSquare(criterion('club:lumen-athletic', 19), league, 19)).toBeNull();
  });

  it('a nation against a league or a club is only easy, but a national manager against his nation is pointless', () => {
    const nation = criterion('country:vesper', 40);
    expect(impliedSquare(nation, criterion('league:lumen', 900), 39)).toBeNull();
    expect(impliedSquare(nation, criterion('manager:quill', 30), 30)).toBe('measured');
  });

  it('never blocks a birth decade or a position', () => {
    expect(impliedSquare(criterion('wildcard:born-1990s', 900), criterion('club:lumen-athletic', 50), 50)).toBeNull();
  });

  it('names the square by its cell', () => {
    const rows = [criterion('club:a'), criterion('trophy:la-liga-title'), criterion('club:b')];
    const columns = [criterion('league:la-liga', 900), criterion('club:c'), criterion('club:d')];
    expect(impliedSquares(rows, columns, [10, 5, 5, 99, 5, 5, 10, 5, 5])).toEqual([{ cell: 3, why: 'rule' }]);
  });
});
