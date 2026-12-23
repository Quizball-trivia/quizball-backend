import { describe, expect, it } from 'vitest';
import { clueConflicts } from '../../src/modules/codenames/codenames.check.js';
import type { DayBoard } from '../../src/modules/codenames/codenames.types.js';

// Invented cards and clues only: the repository is public.
const word = (en: string, ka = en) => ({ en, es: en, tr: en, ru: en, ka });
const board = {
  cards: [{ id: 'mine-1', kind: 'mine' }, { id: 'rival-1', kind: 'theirs' }, { id: 'plain-1', kind: 'neutral' }, { id: 'goal-1', kind: 'owngoal' }],
  clues: [{ word: word('Ostra United', 'ოსტრა'), count: 1, cards: [] }, { word: word('Vélmar'), count: 1, cards: [] }],
} as unknown as DayBoard;

describe('a clue must not fit a card that is not the player\'s', () => {
  it('names the card and the clue number for every kind that costs something, in any language', () => {
    expect(clueConflicts(board, new Map([['rival-1', ['ostra  united']], ['goal-1', ['velmar']], ['plain-1', ['ოსტრა']]])))
      .toEqual(['rival-1 (theirs) also fits clue 1', 'plain-1 (neutral) also fits clue 1', 'goal-1 (owngoal) also fits clue 2']);
  });
  it('leaves the player\'s own cards and other tags alone', () => {
    expect(clueConflicts(board, new Map([['mine-1', ['Ostra United', 'Velmar']], ['rival-1', ['Ostra']]]))).toEqual([]);
  });
});
