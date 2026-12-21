import type { TransactionSql } from '../../db/index.js';
import { config } from '../../core/config.js';
import { AppError, ErrorCode } from '../../core/errors.js';
import { storeRepo } from './store.repo.js';
import { coinBuyable, itemMetaOf } from '../items/items.meta.js';
import {
  cosmeticBundleMetadataSchema,
  cosmeticMetadataSchema,
} from './store.schemas.js';
import {
  GAME_ITEM_PRODUCT_TYPES,
  LEGACY_STORE_PRODUCT_TYPES,
  type CosmeticMetadata,
  type GameItemMetadata,
  type GameItemProductType,
  type LegacyStoreProductType,
  type ProfileCosmeticMetadata,
  type StoreProductRow,
} from './store.types.js';

/**
 * Season 3 game items sold for coins (Quiz Match cosmetics and bundles). Slugs: zm_<kind>_<id>, see
 * supabase/migrations/20261127200001_zone_match_items.sql. The server switch is SEASON3_ITEMS_ENABLED.
 */

/** Season 3 items switch (catalogue, purchases, loadout writes, items match creation). */
export function isSeason3ItemsEnabled(): boolean {
  return config.SEASON3_ITEMS_ENABLED;
}

export function isLegacyProductType(type: string): type is LegacyStoreProductType {
  return (LEGACY_STORE_PRODUCT_TYPES as readonly string[]).includes(type);
}

export function isGameItemProductType(type: string): type is GameItemProductType {
  return (GAME_ITEM_PRODUCT_TYPES as readonly string[]).includes(type);
}

/** The metadata of a game item, or null when it doesn't parse (readers skip such a row; purchases refuse it). */
export function parseGameItemMetadata(type: GameItemProductType, raw: unknown): GameItemMetadata | null {
  const schema = {
    cosmetic: cosmeticMetadataSchema,
    cosmetic_bundle: cosmeticBundleMetadataSchema,
  }[type];
  const parsed = schema.safeParse(raw);
  return parsed.success ? (parsed.data as GameItemMetadata) : null;
}

export interface GameItemGrant {
  product: StoreProductRow;
  quantity: number;
}

export interface GameItemPlan {
  /** Coins charged now. */
  price: number;
  /** Bundles: the list price of the children not owned yet (before the discount). */
  worth: number;
  grants: GameItemGrant[];
}

/** Inventory rows are always written in product-id order (purchases, refunds) so writers can't deadlock. */
const byProductId = (grants: GameItemGrant[]) => [...grants].sort((a, b) => (a.product.id < b.product.id ? -1 : 1));

function invalidMetadata(product: StoreProductRow): AppError {
  return new AppError('Invalid game item metadata', 500, ErrorCode.INTERNAL_ERROR, { productId: product.id, slug: product.slug });
}

function unavailable(product: StoreProductRow, missing: string[]): AppError {
  return new AppError('This item is not available right now', 409, ErrorCode.ITEM_UNAVAILABLE, { slug: product.slug, missing });
}

function earnOnly(product: StoreProductRow): AppError {
  return new AppError('This item is earned, not sold for coins', 409, ErrorCode.EARN_ONLY, { slug: product.slug });
}

function alreadyOwned(product: StoreProductRow): AppError {
  return new AppError('You already own this', 409, ErrorCode.ALREADY_OWNED, { slug: product.slug });
}

/** An active cosmetic of the bundle's own game and slot. */
function activeCosmetic(child: StoreProductRow | undefined, bundle: Pick<CosmeticMetadata | ProfileCosmeticMetadata, 'game' | 'slot'>): child is StoreProductRow {
  if (!child || !child.is_active || child.type !== 'cosmetic' || !coinBuyable(itemMetaOf(child.metadata))) return false;
  const metadata = parseGameItemMetadata('cosmetic', child.metadata) as CosmeticMetadata | ProfileCosmeticMetadata | null;
  return metadata?.game === bundle.game && metadata.slot === bundle.slot;
}

/**
 * What buying `product` costs and grants right now, read in the caller's transaction (the purchase locks the wallet
 * row first, so ownership can't change underneath). Throws ITEM_UNAVAILABLE (a bundle child missing or off sale:
 * nothing is sold) and ALREADY_OWNED (a cosmetic owned, or every child of a bundle).
 */
export async function planGameItemPurchaseInTx(
  tx: TransactionSql,
  userId: string,
  listed: StoreProductRow & { type: GameItemProductType },
  options: { lock?: boolean } = {}
): Promise<GameItemPlan> {
  // A purchase holds the parent and its children FOR SHARE until commit, so a catalogue change (price, sale status)
  // can't land between reading them: what is charged and granted is one consistent catalogue state.
  let product = listed;
  if (options.lock) {
    const [locked] = await storeRepo.getProductsBySlugsInTx(tx, [listed.slug], { forShare: true });
    if (!locked || !locked.is_active || locked.type !== listed.type) throw unavailable(listed, [listed.slug]);
    product = locked as typeof listed;
  }
  const metadata = parseGameItemMetadata(product.type, product.metadata);
  if (!metadata) throw invalidMetadata(product);
  if (!coinBuyable(itemMetaOf(product.metadata))) throw earnOnly(product);
  const children = (slugs: string[]) => storeRepo.getProductsBySlugsInTx(tx, slugs, { forShare: options.lock === true });

  switch (product.type) {
    case 'cosmetic': {
      const owned = await storeRepo.getInventoryQuantitiesInTx(tx, userId, [product.id]);
      if (owned.has(product.id)) throw alreadyOwned(product);
      return { price: product.price_cents, worth: product.price_cents, grants: [{ product, quantity: 1 }] };
    }

    case 'cosmetic_bundle': {
      const bundle = metadata as Extract<GameItemMetadata, { bundleId: string }>;
      const slugs = [...new Set(bundle.items)];
      const rows = await children(slugs);
      const bySlug = new Map(rows.map((child) => [child.slug, child]));
      const missing = slugs.filter((slug) => !activeCosmetic(bySlug.get(slug), bundle));
      if (missing.length > 0) throw unavailable(product, missing);
      const items = slugs.map((slug) => bySlug.get(slug)!);
      const owned = await storeRepo.getInventoryQuantitiesInTx(tx, userId, items.map((item) => item.id));
      const unowned = items.filter((item) => !owned.has(item.id));
      if (unowned.length === 0) throw alreadyOwned(product);
      const worth = unowned.reduce((sum, item) => sum + item.price_cents, 0);
      // Exact, never rounded up: the quote endpoint shows the same number.
      const price = Math.floor((worth * (100 - bundle.discountPercent)) / 100);
      if (price <= 0) throw invalidMetadata(product);
      return { price, worth, grants: byProductId(unowned.map((item) => ({ product: item, quantity: 1 }))) };
    }
  }
}
