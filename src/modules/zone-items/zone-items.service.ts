import { z } from 'zod';
import { AppError, ErrorCode } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { isDarkArtsTester } from '../moments/dark-arts-testers.js';
import { DARK_ART_GOALS } from '../moments/moments.constants.js';
import { isSeason3ItemsEnabled, parseGameItemMetadata } from '../store/game-items.js';
import { COSMETIC_SLOTS, ZONE_MATCH_GAME, type CosmeticMetadata, type CosmeticSlot } from '../store/store.types.js';
import { zoneItemsRepo, type LoadoutValues } from './zone-items.repo.js';

export { isSeason3ItemsEnabled } from '../store/game-items.js';

/** Free cosmetics every player has; they are not products (web: locker.ts / zoneMatch.tifos.ts). */
export const ZONE_MATCH_FREE_DEFAULTS: Readonly<Record<CosmeticSlot, string>> = {
  celebration: 'classic',
  ball: 'classic',
  tifo: 'matchday-mix',
};

export interface ZoneLocker {
  /** SEASON3_ITEMS_ENABLED: purchases and loadout changes are on. */
  enabled: boolean;
  /** Item ids of the paid cosmetics owned, per slot (the free defaults are implicit). */
  owned: Record<CosmeticSlot, string[]>;
  defaults: Record<CosmeticSlot, string>;
  equipped: Record<CosmeticSlot, string>;
}

const loadoutValueSchema = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/).nullable().optional();

export const zoneLoadoutBodySchema = z
  .object({ celebration: loadoutValueSchema, ball: loadoutValueSchema, tifo: loadoutValueSchema })
  .strict()
  .refine((body) => COSMETIC_SLOTS.some((slot) => body[slot] !== undefined), { message: 'Nothing to change' });

export type ZoneLoadoutBody = z.infer<typeof zoneLoadoutBodySchema>;

export const zoneQuoteParamsSchema = z.object({ slug: z.string().min(1).max(120) });

interface OwnedItems {
  cosmetics: Record<CosmeticSlot, Set<string>>;
}

async function readOwned(userId: string): Promise<OwnedItems> {
  const cosmetics: Record<CosmeticSlot, Set<string>> = { celebration: new Set(isDarkArtsTester(userId) ? DARK_ART_GOALS : []), ball: new Set(), tifo: new Set() };
  for (const row of await zoneItemsRepo.listGameItemInventory(userId, ZONE_MATCH_GAME)) {
    const metadata = parseGameItemMetadata(row.type, row.metadata);
    if (!metadata) {
      logger.warn({ userId, productId: row.product_id, slug: row.slug }, 'Skipping owned game item with invalid metadata');
      continue;
    }
    const cosmetic = metadata as CosmeticMetadata;
    cosmetics[cosmetic.slot].add(cosmetic.itemId);
  }
  return { cosmetics };
}

const ownsCosmetic = (owned: OwnedItems, slot: CosmeticSlot, itemId: string) =>
  itemId === ZONE_MATCH_FREE_DEFAULTS[slot] || owned.cosmetics[slot].has(itemId);

function equippedFrom(owned: OwnedItems, loadout: LoadoutValues | null): Record<CosmeticSlot, string> {
  const pick = (slot: CosmeticSlot) => {
    const stored = loadout?.[slot];
    return stored && ownsCosmetic(owned, slot, stored) ? stored : ZONE_MATCH_FREE_DEFAULTS[slot];
  };
  return { celebration: pick('celebration'), ball: pick('ball'), tifo: pick('tifo') };
}

export const zoneItemsService = {
  async getLocker(userId: string): Promise<ZoneLocker> {
    const [owned, loadout] = await Promise.all([readOwned(userId), zoneItemsRepo.getLoadout(userId, ZONE_MATCH_GAME)]);
    return {
      enabled: isSeason3ItemsEnabled(),
      owned: {
        celebration: [...owned.cosmetics.celebration].sort(),
        ball: [...owned.cosmetics.ball].sort(),
        tifo: [...owned.cosmetics.tifo].sort(),
      },
      defaults: { ...ZONE_MATCH_FREE_DEFAULTS },
      equipped: equippedFrom(owned, loadout),
    };
  },

  /** Equips per slot (null = the free default); each item must be owned or the free default. */
  async setLoadout(userId: string, body: ZoneLoadoutBody): Promise<ZoneLocker> {
    if (!isSeason3ItemsEnabled()) {
      throw new AppError('Quiz Match items are switched off', 403, ErrorCode.FEATURE_DISABLED);
    }
    const owned = await readOwned(userId);
    // Only the slots in the body are written (null = the free default), so two edits of different slots both stick.
    const changes: Partial<LoadoutValues> = {};
    for (const slot of COSMETIC_SLOTS) {
      const requested = body[slot];
      if (requested === undefined) continue;
      if (requested === null || requested === ZONE_MATCH_FREE_DEFAULTS[slot]) {
        changes[slot] = null;
        continue;
      }
      if (!ownsCosmetic(owned, slot, requested)) {
        throw new AppError('You do not own this item', 400, ErrorCode.NOT_OWNED, { slot, itemId: requested });
      }
      changes[slot] = requested;
    }
    await zoneItemsRepo.updateLoadoutSlots(userId, ZONE_MATCH_GAME, changes);
    return this.getLocker(userId);
  },
};
