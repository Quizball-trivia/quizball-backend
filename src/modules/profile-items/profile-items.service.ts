import { z } from 'zod';
import { AppError, ErrorCode } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { isSeason3ItemsEnabled, parseGameItemMetadata } from '../store/game-items.js';
import { PROFILE_ITEMS_GAME, type ProfileCosmeticMetadata } from '../store/store.types.js';
import { profileItemsRepo, type ProfileLoadoutRow } from './profile-items.repo.js';

/** Everyone owns it; it is not a product (web: features/card-animations/catalog.ts). */
export const CARD_ANIMATION_FREE_DEFAULT = 'idle-bounce';

export interface CardAnimationLocker {
  /** SEASON3_ITEMS_ENABLED: buying, picking and showing card animations are on. */
  enabled: boolean;
  /** Item ids of the paid animations owned (the free default is implicit). */
  owned: string[];
  default: string;
  /** The picked animation while still owned, else the free default. */
  equipped: string;
  /** The "Animate my card" switch. */
  on: boolean;
}

const animationIdSchema = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);

export const cardAnimationBodySchema = z
  .object({ animation: animationIdSchema.nullable().optional(), on: z.boolean().optional() })
  .strict()
  .refine((body) => body.animation !== undefined || body.on !== undefined, { message: 'Nothing to change' });

export type CardAnimationBody = z.infer<typeof cardAnimationBodySchema>;

async function ownedAnimations(userId: string): Promise<Set<string>> {
  const owned = new Set<string>();
  for (const row of await profileItemsRepo.listOwnedCosmetics(userId)) {
    const metadata = parseGameItemMetadata('cosmetic', row.metadata) as ProfileCosmeticMetadata | null;
    if (!metadata || metadata.game !== PROFILE_ITEMS_GAME) {
      logger.warn({ userId, productId: row.product_id, slug: row.slug }, 'Skipping owned profile item with invalid metadata');
      continue;
    }
    if (metadata.slot === 'card_animation') owned.add(metadata.itemId);
  }
  return owned;
}

const owns = (owned: Set<string>, id: string) => id === CARD_ANIMATION_FREE_DEFAULT || owned.has(id);

function equippedFrom(owned: Set<string>, loadout: ProfileLoadoutRow | null): string {
  const stored = loadout?.card_animation;
  return stored && owns(owned, stored) ? stored : CARD_ANIMATION_FREE_DEFAULT;
}

export const profileItemsService = {
  async getCardAnimations(userId: string): Promise<CardAnimationLocker> {
    // Switched off: nothing is read (this code may run before its migration).
    if (!isSeason3ItemsEnabled()) {
      return { enabled: false, owned: [], default: CARD_ANIMATION_FREE_DEFAULT, equipped: CARD_ANIMATION_FREE_DEFAULT, on: false };
    }
    const [owned, loadout] = await Promise.all([ownedAnimations(userId), profileItemsRepo.getLoadout(userId)]);
    return {
      enabled: isSeason3ItemsEnabled(),
      owned: [...owned].sort(),
      default: CARD_ANIMATION_FREE_DEFAULT,
      equipped: equippedFrom(owned, loadout),
      on: loadout?.card_animation_on ?? false,
    };
  },

  /** Picks an animation (null = the free default) and/or switches it on/off; the animation must be owned. */
  async setCardAnimation(userId: string, body: CardAnimationBody): Promise<CardAnimationLocker> {
    if (!isSeason3ItemsEnabled()) {
      throw new AppError('Profile items are switched off', 403, ErrorCode.FEATURE_DISABLED);
    }
    const changes: { animation?: string | null; on?: boolean } = {};
    if (body.on !== undefined) changes.on = body.on;
    if (body.animation !== undefined) {
      if (body.animation === null || body.animation === CARD_ANIMATION_FREE_DEFAULT) {
        changes.animation = null;
      } else if (!owns(await ownedAnimations(userId), body.animation)) {
        throw new AppError('You do not own this item', 400, ErrorCode.NOT_OWNED, { slot: 'card_animation', itemId: body.animation });
      } else {
        changes.animation = body.animation;
      }
    }
    await profileItemsRepo.updateCardAnimation(userId, changes);
    return this.getCardAnimations(userId);
  },

  /** What a viewer of this profile sees play: the picked animation (or the default) while switched on; else null. */
  async publicCardAnimation(userId: string): Promise<string | null> {
    if (!isSeason3ItemsEnabled()) return null;
    const loadout = await profileItemsRepo.getLoadout(userId);
    if (!loadout?.card_animation_on) return null;
    if (!loadout.card_animation) return CARD_ANIMATION_FREE_DEFAULT;
    return equippedFrom(await ownedAnimations(userId), loadout);
  },
};
