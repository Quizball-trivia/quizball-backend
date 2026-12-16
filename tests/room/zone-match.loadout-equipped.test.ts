import { beforeEach, describe, expect, it, vi } from 'vitest';

const repo = vi.hoisted(() => ({ listGameItemInventory: vi.fn(), getLoadout: vi.fn() }));
vi.mock('../../src/modules/zone-items/zone-items.repo.js', () => ({ zoneItemsRepo: repo }));

const { ZONE_MATCH_GAME } = await import('../../src/modules/store/store.types.js');
const { equippedOrFree, memberLoadout } = await import('../../src/modules/room/games/zone-match/zone-match.loadouts.js');

describe('Quiz Match loadout: the equipped item, no shuffle (owner 12-16)', () => {
  it('plays the equipped item while it is owned', () => {
    expect(equippedOrFree('samba', new Set(['samba', 'siu']), 'classic')).toBe('samba');
    expect(equippedOrFree('inferno', new Set(['inferno']), 'matchday-mix')).toBe('inferno');
  });

  it('plays the free default when nothing is equipped', () => {
    expect(equippedOrFree(null, new Set(['samba', 'siu']), 'classic')).toBe('classic');
    expect(equippedOrFree(undefined, new Set(), 'matchday-mix')).toBe('matchday-mix');
  });

  it('falls back to the free default when the equipped item is no longer owned', () => {
    expect(equippedOrFree('siu', new Set(['samba']), 'classic')).toBe('classic');
  });
});

describe('memberLoadout', () => {
  beforeEach(() => {
    repo.listGameItemInventory.mockResolvedValue([
      { type: 'helpline', slug: 'zm_helpline_fans', quantity: 2, metadata: { game: ZONE_MATCH_GAME, helplineId: 'fans' } },
      { type: 'cosmetic', slug: 'zm_celebration_samba', quantity: 1, metadata: { game: ZONE_MATCH_GAME, slot: 'celebration', itemId: 'samba', rarity: 'rare' } },
      { type: 'cosmetic', slug: 'zm_celebration_siu', quantity: 1, metadata: { game: ZONE_MATCH_GAME, slot: 'celebration', itemId: 'siu', rarity: 'legendary' } },
      { type: 'cosmetic', slug: 'zm_tifo_inferno', quantity: 1, metadata: { game: ZONE_MATCH_GAME, slot: 'tifo', itemId: 'inferno', rarity: 'epic' } },
    ]);
  });

  it('brings the equipped celebration and tifo, every match the same', async () => {
    repo.getLoadout.mockResolvedValue({ celebration: 'siu', ball: null, tifo: 'inferno' });
    for (let i = 0; i < 5; i += 1) {
      expect(await memberLoadout('u1', ['fans'])).toEqual({ helplines: ['fans'], celebration: 'siu', tifo: 'inferno' });
    }
  });

  it('keeps the helplines when the equipped items cannot be read', async () => {
    repo.getLoadout.mockRejectedValue(new Error('db down'));
    expect(await memberLoadout('u1', ['fans'])).toEqual({ helplines: ['fans'], celebration: 'classic', tifo: 'matchday-mix' });
  });
});
