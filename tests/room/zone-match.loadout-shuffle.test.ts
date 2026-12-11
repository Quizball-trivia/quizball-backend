import { describe, expect, it } from 'vitest';
import { pickBought } from '../../src/modules/room/games/zone-match/zone-match.loadouts.js';

describe('Quiz Match loadout: a bought item at random per match (owner 12-08)', () => {
  it('plays the free default when nothing is bought', () => {
    expect(pickBought(new Set(), 'classic', () => 0.5)).toBe('classic');
    expect(pickBought(new Set(['classic']), 'classic', () => 0.5)).toBe('classic');
  });

  it('picks only among the bought ones, never the free default', () => {
    const bought = new Set(['samba', 'siu', 'classic']);
    const seen = new Set([0, 0.2, 0.4, 0.6, 0.8, 0.999].map((r) => pickBought(bought, 'classic', () => r)));
    expect(seen).toEqual(new Set(['samba', 'siu']));
  });

  it('a random of exactly 1 still lands on the last item', () => {
    expect(pickBought(new Set(['inferno', 'hoops']), 'matchday-mix', () => 1)).toBe('hoops');
  });
});
