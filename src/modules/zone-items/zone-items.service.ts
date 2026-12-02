import { z } from 'zod';
import { sql, type TransactionSql } from '../../db/index.js';
import { AppError, ErrorCode } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { canonicalHelplineId, isSeason3ItemsEnabled, parseGameItemMetadata, zoneHelplineSlug } from '../store/game-items.js';
import { storeRepo } from '../store/store.repo.js';
import {
  COSMETIC_SLOTS,
  ZONE_MATCH_GAME,
  ZONE_MATCH_HELPLINE_IDS,
  type CosmeticMetadata,
  type CosmeticSlot,
  type ZoneMatchHelplineId,
} from '../store/store.types.js';
import { zoneItemsRepo, type LoadoutValues, type RestoredSpend } from './zone-items.repo.js';

export { isSeason3ItemsEnabled } from '../store/game-items.js';

/** Free cosmetics every player has; they are not products (web: locker.ts / zoneMatch.tifos.ts). */
export const ZONE_MATCH_FREE_DEFAULTS: Readonly<Record<CosmeticSlot, string>> = {
  celebration: 'classic',
  ball: 'classic',
  tifo: 'matchday-mix',
};

/** Once per account, on the first locker read with items on (ECONOMY.md, free supply). */
export const ZONE_MATCH_STARTER_GIFT_KEY = 'zone_match_starter_v1';
export const ZONE_MATCH_STARTER_HELPLINES: readonly ZoneMatchHelplineId[] = ['fifty', 'swap', 'fans'];

export interface ZoneLocker {
  /** SEASON3_ITEMS_ENABLED: purchases, the starter gift and loadout changes are on. */
  enabled: boolean;
  helplines: Record<ZoneMatchHelplineId, number>;
  /** Item ids of the paid cosmetics owned, per slot (the free defaults are implicit). */
  owned: Record<CosmeticSlot, string[]>;
  defaults: Record<CosmeticSlot, string>;
  equipped: Record<CosmeticSlot, string>;
  /** True on the read that granted the starter helplines. */
  starterGiftGranted: boolean;
}

const loadoutValueSchema = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/).nullable().optional();

export const zoneLoadoutBodySchema = z
  .object({ celebration: loadoutValueSchema, ball: loadoutValueSchema, tifo: loadoutValueSchema })
  .strict()
  .refine((body) => COSMETIC_SLOTS.some((slot) => body[slot] !== undefined), { message: 'Nothing to change' });

export type ZoneLoadoutBody = z.infer<typeof zoneLoadoutBodySchema>;

export const zoneQuoteParamsSchema = z.object({ slug: z.string().min(1).max(120) });

interface OwnedItems {
  helplines: Record<ZoneMatchHelplineId, number>;
  cosmetics: Record<CosmeticSlot, Set<string>>;
}

async function readOwned(userId: string): Promise<OwnedItems> {
  const helplines = Object.fromEntries(ZONE_MATCH_HELPLINE_IDS.map((id) => [id, 0])) as Record<ZoneMatchHelplineId, number>;
  const cosmetics: Record<CosmeticSlot, Set<string>> = { celebration: new Set(), ball: new Set(), tifo: new Set() };
  for (const row of await zoneItemsRepo.listGameItemInventory(userId, ZONE_MATCH_GAME)) {
    const metadata = parseGameItemMetadata(row.type, row.metadata);
    if (!metadata) {
      logger.warn({ userId, productId: row.product_id, slug: row.slug }, 'Skipping owned game item with invalid metadata');
      continue;
    }
    if (row.type === 'helpline') {
      const helplineId = canonicalHelplineId(row);
      if (helplineId) helplines[helplineId] += row.quantity;
    } else if (row.type === 'cosmetic') {
      const cosmetic = metadata as CosmeticMetadata;
      cosmetics[cosmetic.slot].add(cosmetic.itemId);
    }
  }
  return { helplines, cosmetics };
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

class StarterGiftUnavailable extends Error {}

export const zoneItemsService = {
  /**
   * Grants the starter helplines once per account: the marker and the three items are written in one transaction, so
   * concurrent first reads grant exactly once, and a missing/off-sale helpline grants nothing (retried next read).
   */
  async grantStarterGiftIfDue(userId: string): Promise<boolean> {
    if (!isSeason3ItemsEnabled()) return false;
    if (await zoneItemsRepo.hasGrant(userId, ZONE_MATCH_STARTER_GIFT_KEY)) return false;
    try {
      return await sql.begin(async (tx) => {
        if (!(await zoneItemsRepo.insertGrantInTx(tx, userId, ZONE_MATCH_STARTER_GIFT_KEY))) return false;
        const slugs = ZONE_MATCH_STARTER_HELPLINES.map(zoneHelplineSlug);
        // Rows come back in product-id order: inventory is always written in that order (see game-items byProductId).
        const products = await storeRepo.getProductsBySlugsInTx(tx, slugs, { forShare: true });
        for (const slug of slugs) {
          const product = products.find((row) => row.slug === slug);
          if (!product || !product.is_active || !canonicalHelplineId(product)) throw new StarterGiftUnavailable(slug);
        }
        for (const product of products) await storeRepo.upsertInventoryInTx(tx, userId, product.id, 1);
        return true;
      });
    } catch (error) {
      if (!(error instanceof StarterGiftUnavailable)) throw error;
      logger.warn({ userId, slug: error.message }, 'Quiz Match starter gift skipped: helpline product unavailable');
      return false;
    }
  },

  async getLocker(userId: string): Promise<ZoneLocker> {
    const starterGiftGranted = await this.grantStarterGiftIfDue(userId);
    const [owned, loadout] = await Promise.all([readOwned(userId), zoneItemsRepo.getLoadout(userId, ZONE_MATCH_GAME)]);
    return {
      enabled: isSeason3ItemsEnabled(),
      helplines: owned.helplines,
      owned: {
        celebration: [...owned.cosmetics.celebration].sort(),
        ball: [...owned.cosmetics.ball].sort(),
        tifo: [...owned.cosmetics.tifo].sort(),
      },
      defaults: { ...ZONE_MATCH_FREE_DEFAULTS },
      equipped: equippedFrom(owned, loadout),
      starterGiftGranted,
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

  /**
   * Step B (match runtime): uses one owned helpline in the command's transaction and records the spend. False when the
   * seat holds none (the runtime refuses the command); nothing is written then.
   */
  async spendHelplineInTx(
    tx: TransactionSql,
    input: { matchId: string; userId: string; commandId: string; helplineId: ZoneMatchHelplineId }
  ): Promise<boolean> {
    const product = await storeRepo.getProductBySlugInTx(tx, zoneHelplineSlug(input.helplineId), true);
    if (!product || canonicalHelplineId(product) !== input.helplineId) return false;
    // Lock order users → inventory (as purchases): the spend's FK insert needs KEY SHARE on the user anyway, and taking
    // it after the inventory row would deadlock with a purchase holding the user row and upserting this item.
    await zoneItemsRepo.lockUsersInTx(tx, [input.userId]);
    if (!(await storeRepo.consumeInventoryItemInTx(tx, input.userId, product.id))) return false;
    await zoneItemsRepo.recordSpendInTx(tx, { matchId: input.matchId, userId: input.userId, commandId: input.commandId, productId: product.id });
    return true;
  },

  /** Step B (match finish, cancelled matches only): returns every unrestored spend of the match, exactly once. */
  restoreSpendsForMatchInTx(tx: TransactionSql, matchId: string): Promise<RestoredSpend[]> {
    return zoneItemsRepo.restoreSpendsForMatchInTx(tx, matchId);
  },
};
