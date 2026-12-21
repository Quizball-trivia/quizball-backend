import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import '../setup.js';

vi.mock('../../src/db/index.js', () => ({ sql: vi.fn() }));
vi.mock('../../src/modules/profile-items/profile-items.repo.js', () => ({
  profileItemsRepo: { listOwnedCosmetics: vi.fn(), getLoadout: vi.fn(), updateCardAnimation: vi.fn() },
}));

const { config } = await import('../../src/core/config.js');
const { parseGameItemMetadata } = await import('../../src/modules/store/game-items.js');
const { profileItemsRepo } = await import('../../src/modules/profile-items/profile-items.repo.js');
const { cardAnimationBodySchema, profileItemsService, CARD_ANIMATION_FREE_DEFAULT } = await import(
  '../../src/modules/profile-items/profile-items.service.js'
);

const owned = (...ids: string[]) =>
  ids.map((itemId, i) => ({
    product_id: `p${i}`,
    slug: `card_anim_${itemId}`,
    metadata: { game: 'profile', slot: 'card_animation', itemId, rarity: 'common' },
  }));

describe('profile cosmetic metadata', () => {
  it('parses a card animation and its bundle next to the Quiz Match cosmetics', () => {
    expect(parseGameItemMetadata('cosmetic', { game: 'profile', slot: 'card_animation', itemId: 'keepy-ups', rarity: 'common' })).toMatchObject({ game: 'profile', itemId: 'keepy-ups' });
    expect(parseGameItemMetadata('cosmetic', { game: 'zone_match', slot: 'ball', itemId: 'winter', rarity: 'rare' })).toMatchObject({ game: 'zone_match', slot: 'ball' });
    expect(parseGameItemMetadata('cosmetic_bundle', { game: 'profile', bundleId: 'ballSkills', slot: 'card_animation', items: ['a', 'b'], discountPercent: 25 })).not.toBeNull();
  });

  it('refuses a slot of the other game', () => {
    expect(parseGameItemMetadata('cosmetic', { game: 'profile', slot: 'ball', itemId: 'x', rarity: 'common' })).toBeNull();
    expect(parseGameItemMetadata('cosmetic', { game: 'zone_match', slot: 'card_animation', itemId: 'x', rarity: 'common' })).toBeNull();
    expect(parseGameItemMetadata('cosmetic_bundle', { game: 'zone_match', bundleId: 'b', slot: 'card_animation', items: ['a', 'b'], discountPercent: 25 })).toBeNull();
  });
});

describe('card animation body', () => {
  it('needs a change and accepts only safe ids', () => {
    expect(cardAnimationBodySchema.safeParse({}).success).toBe(false);
    expect(cardAnimationBodySchema.safeParse({ on: true }).success).toBe(true);
    expect(cardAnimationBodySchema.safeParse({ animation: null }).success).toBe(true);
    expect(cardAnimationBodySchema.safeParse({ animation: 'keepy-ups', on: false }).success).toBe(true);
    expect(cardAnimationBodySchema.safeParse({ animation: '<b>' }).success).toBe(false);
    expect(cardAnimationBodySchema.safeParse({ on: true, extra: 1 }).success).toBe(false);
  });
});

describe('profileItemsService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    config.SEASON3_ITEMS_ENABLED = true;
    (profileItemsRepo.listOwnedCosmetics as Mock).mockResolvedValue(owned('keepy-ups'));
    (profileItemsRepo.getLoadout as Mock).mockResolvedValue(null);
  });
  afterEach(() => {
    config.SEASON3_ITEMS_ENABLED = false;
  });

  it('a new player: the free default, switched off', async () => {
    (profileItemsRepo.listOwnedCosmetics as Mock).mockResolvedValue([]);
    expect(await profileItemsService.getCardAnimations('u')).toEqual({ enabled: true, owned: [], default: CARD_ANIMATION_FREE_DEFAULT, equipped: CARD_ANIMATION_FREE_DEFAULT, on: false });
  });

  it('skips owned rows with bad metadata or of another slot', async () => {
    (profileItemsRepo.listOwnedCosmetics as Mock).mockResolvedValue([
      ...owned('keepy-ups'),
      { product_id: 'x', slug: 'broken', metadata: { game: 'profile', slot: 'card_animation' } },
    ]);
    expect((await profileItemsService.getCardAnimations('u')).owned).toEqual(['keepy-ups']);
  });

  it('equips an owned animation and switches on', async () => {
    await profileItemsService.setCardAnimation('u', { animation: 'keepy-ups', on: true });
    expect(profileItemsRepo.updateCardAnimation).toHaveBeenCalledWith('u', { animation: 'keepy-ups', on: true });
  });

  it('refuses an animation not owned (400 not_owned), nothing written', async () => {
    await expect(profileItemsService.setCardAnimation('u', { animation: 'somersault' })).rejects.toMatchObject({ statusCode: 400, code: 'not_owned' });
    expect(profileItemsRepo.updateCardAnimation).not.toHaveBeenCalled();
  });

  it('the free default (or null) is stored as null; on/off alone leaves the pick', async () => {
    await profileItemsService.setCardAnimation('u', { animation: CARD_ANIMATION_FREE_DEFAULT });
    expect(profileItemsRepo.updateCardAnimation).toHaveBeenLastCalledWith('u', { animation: null });
    await profileItemsService.setCardAnimation('u', { on: false });
    expect(profileItemsRepo.updateCardAnimation).toHaveBeenLastCalledWith('u', { on: false });
  });

  it('switch off: writes are refused (403 feature_disabled) and nobody sees an animation', async () => {
    config.SEASON3_ITEMS_ENABLED = false;
    (profileItemsRepo.getLoadout as Mock).mockResolvedValue({ card_animation: 'keepy-ups', card_animation_on: true });
    await expect(profileItemsService.setCardAnimation('u', { on: true })).rejects.toMatchObject({ statusCode: 403, code: 'feature_disabled' });
    expect(await profileItemsService.publicCardAnimation('u')).toBeNull();
    expect(await profileItemsService.getCardAnimations('u')).toEqual({ enabled: false, owned: [], default: CARD_ANIMATION_FREE_DEFAULT, equipped: CARD_ANIMATION_FREE_DEFAULT, on: false });
    expect(profileItemsRepo.getLoadout).not.toHaveBeenCalled();
  });

  it('what viewers see: off → null; on → the pick while owned, else the free default', async () => {
    (profileItemsRepo.getLoadout as Mock).mockResolvedValue({ card_animation: 'keepy-ups', card_animation_on: false });
    expect(await profileItemsService.publicCardAnimation('u')).toBeNull();
    (profileItemsRepo.getLoadout as Mock).mockResolvedValue({ card_animation: 'keepy-ups', card_animation_on: true });
    expect(await profileItemsService.publicCardAnimation('u')).toBe('keepy-ups');
    (profileItemsRepo.getLoadout as Mock).mockResolvedValue({ card_animation: 'somersault', card_animation_on: true });
    expect(await profileItemsService.publicCardAnimation('u')).toBe(CARD_ANIMATION_FREE_DEFAULT);
    (profileItemsRepo.getLoadout as Mock).mockResolvedValue({ card_animation: null, card_animation_on: true });
    expect(await profileItemsService.publicCardAnimation('u')).toBe(CARD_ANIMATION_FREE_DEFAULT);
  });
});
