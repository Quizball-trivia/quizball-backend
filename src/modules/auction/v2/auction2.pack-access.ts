import { config } from '../../../core/config.js';
import { sql, type TransactionSql } from '../../../db/index.js';
import { logger } from '../../../core/logger.js';
import type { StoreProductRow } from '../../store/store.types.js';
import { auctionPackMetadataSchema } from '../../store/real-money.js';
import { holdsAllItems } from '../../store/all-items.js';

/**
 * Who may play which Auction 2.0 pack (owner 2026-12-16). With the switch off every pack is free, as before. With it
 * on, only AUCTION_FREE_PACKS are free; any other pack is hosted only by a member holding it (an unrevoked row in
 * auction_pack_entitlements), and is sold only while an active `auction_pack` product names it. Fails closed: a pack no
 * product sells is locked, not free. This gates friendly rooms only: ranked, the queue and practice deal any pack.
 */

type PacksChangedListener = (userId: string) => void;
let packsChanged: PacksChangedListener | null = null;

/** Set once at boot by the socket server: rooms hosted by someone whose packs changed re-send their state. */
export function setAuctionPacksChangedListener(listener: PacksChangedListener | null): void {
  packsChanged = listener;
}

/** Best effort, after the change committed. */
export function announceAuctionPacksChanged(userId: string): void {
  try {
    packsChanged?.(userId);
  } catch {
    // A room screen that misses this refreshes on its next state change.
  }
}

export function auctionPacksPaidOn(): boolean {
  return config.AUCTION_PACKS_PAID && config.REAL_MONEY_ENABLED;
}

/** Packs are sold only while the Auction itself is playable: a pack bought during an Auction outage would not start. */
export function auctionPacksOnSale(): boolean {
  return auctionPacksPaidOn() && config.AUCTION_ENABLED && config.AUCTION_V2_ENABLED;
}

export function isFreeAuctionPack(slug: string): boolean {
  return !auctionPacksPaidOn() || config.AUCTION_FREE_PACKS.includes(slug);
}

/** A pack's place in the shop: what it costs alone, and the product that sells it. */
export interface AuctionPackPrice {
  productSlug: string;
  priceCents: number;
}

export interface AuctionPackCatalogue {
  /** By pack slug: the single-pack product. */
  singles: Map<string, AuctionPackPrice>;
  /** Every pack at once, when such a product is on sale. */
  bundle: (AuctionPackPrice & { packs: string[] }) | null;
}

/** The fixed prices (owner 2026-12-16): a product at any other price is not sold. */
export const AUCTION_PACK_SINGLE_CENTS = 99;
export const AUCTION_PACK_BUNDLE_CENTS = 499;

/**
 * The Auction pack products on sale now (none while the switch is off): singles at $0.99, and the bundle at $4.99 only
 * when it is exactly every paid single on sale (it promises all of them).
 */
export async function auctionPackCatalogue(): Promise<AuctionPackCatalogue> {
  const catalogue: AuctionPackCatalogue = { singles: new Map(), bundle: null };
  if (!auctionPacksPaidOn()) return catalogue;
  const rows = await sql<StoreProductRow[]>`
    SELECT * FROM store_products WHERE type = 'auction_pack' AND is_active = true AND currency = 'usd' ORDER BY sort_order, slug
  `;
  for (const row of rows) {
    const parsed = auctionPackMetadataSchema.safeParse(row.metadata);
    if (!parsed.success) continue;
    if ('packSlug' in parsed.data) {
      if (row.price_cents === AUCTION_PACK_SINGLE_CENTS && !isFreeAuctionPack(parsed.data.packSlug)) {
        catalogue.singles.set(parsed.data.packSlug, { productSlug: row.slug, priceCents: row.price_cents });
      }
    } else if (!catalogue.bundle && row.price_cents === AUCTION_PACK_BUNDLE_CENTS) {
      const packs = [...new Set(parsed.data.packSlugs)].filter((slug) => !isFreeAuctionPack(slug));
      catalogue.bundle = { productSlug: row.slug, priceCents: row.price_cents, packs };
    }
  }
  const bundle = catalogue.bundle;
  if (bundle) {
    const singles = [...catalogue.singles.keys()];
    const whole = bundle.packs.length > 1 && bundle.packs.length === singles.length && singles.every((slug) => bundle.packs.includes(slug));
    if (!whole) {
      logger.error({ bundle: bundle.productSlug, packs: bundle.packs, singles }, 'Auction bundle is not every paid pack on sale; not sold');
      catalogue.bundle = null;
    }
  }
  return catalogue;
}

/** For a test account that holds everything (store/all-items): every pack there is. */
async function everyPack(q: TransactionSql | typeof sql): Promise<Set<string>> {
  const rows = await q.unsafe<{ slug: string }[]>(`SELECT slug FROM auction_packs WHERE status = 'active'`);
  return new Set(rows.map((row) => row.slug));
}

export const auctionPackEntitlementsRepo = {
  /** The paid packs a member holds (an unrevoked row from any purchase). */
  async heldBy(userId: string): Promise<Set<string>> {
    if (holdsAllItems(userId)) return everyPack(sql);
    const rows = await sql<{ pack_slug: string }[]>`
      SELECT DISTINCT pack_slug FROM auction_pack_entitlements WHERE user_id = ${userId} AND revoked_at IS NULL
    `;
    return new Set(rows.map((row) => row.pack_slug));
  },

  async heldByInTx(tx: TransactionSql, userId: string): Promise<Set<string>> {
    if (holdsAllItems(userId)) return everyPack(tx);
    const rows = await tx.unsafe<{ pack_slug: string }[]>(
      `SELECT DISTINCT pack_slug FROM auction_pack_entitlements WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId]
    );
    return new Set(rows.map((row) => row.pack_slug));
  },

  /**
   * Packs not to sell again: held, or taken back by a refund still pending or a dispute still open (that reversal can be
   * undone, which restores the pack, and a second copy would have been paid for twice).
   */
  async notForSaleToInTx(tx: TransactionSql | typeof sql, userId: string): Promise<Set<string>> {
    if (holdsAllItems(userId)) return everyPack(tx);
    const rows = await tx.unsafe<{ pack_slug: string }[]>(
      `SELECT DISTINCT e.pack_slug FROM auction_pack_entitlements e
       LEFT JOIN store_purchases p ON p.id = e.purchase_id
       WHERE e.user_id = $1 AND (e.revoked_at IS NULL OR (p.clawback ->> 'provisional') = 'true')`,
      [userId]
    );
    return new Set(rows.map((row) => row.pack_slug));
  },

  /** Held and not-for-sale packs from one statement (one snapshot): a grant landing between two reads can't skew them. */
  async packStatesOf(userId: string): Promise<{ held: Set<string>; notForSale: Set<string> }> {
    if (holdsAllItems(userId)) {
      const packs = await everyPack(sql);
      return { held: packs, notForSale: packs };
    }
    const rows = await sql.unsafe<{ pack_slug: string; held: boolean }[]>(
      `SELECT e.pack_slug, bool_or(e.revoked_at IS NULL) AS held FROM auction_pack_entitlements e
       LEFT JOIN store_purchases p ON p.id = e.purchase_id
       WHERE e.user_id = $1 AND (e.revoked_at IS NULL OR (p.clawback ->> 'provisional') = 'true')
       GROUP BY e.pack_slug`,
      [userId]
    );
    return { held: new Set(rows.filter((row) => row.held).map((row) => row.pack_slug)), notForSale: new Set(rows.map((row) => row.pack_slug)) };
  },

  /** One row per pack for this purchase; repeating a grant changes nothing. */
  async grantInTx(tx: TransactionSql, userId: string, purchaseId: string, packs: readonly string[]): Promise<void> {
    if (packs.length === 0) return;
    // Slugs are [a-z0-9-] (quote schema), so a comma-joined list is unambiguous.
    await tx.unsafe(
      `INSERT INTO auction_pack_entitlements (user_id, pack_slug, purchase_id)
       SELECT $1, slug, $2 FROM unnest(string_to_array($3, ',')) AS slug
       ON CONFLICT (user_id, pack_slug, purchase_id) DO NOTHING`,
      [userId, purchaseId, packs.join(',')]
    );
  },

  /** A full reversal: the purchase's packs stop counting. Returns the packs revoked now. */
  async revokePurchaseInTx(tx: TransactionSql, purchaseId: string): Promise<string[]> {
    const rows = await tx.unsafe<{ pack_slug: string }[]>(
      `UPDATE auction_pack_entitlements SET revoked_at = now() WHERE purchase_id = $1 AND revoked_at IS NULL RETURNING pack_slug`,
      [purchaseId]
    );
    return rows.map((row) => row.pack_slug);
  },

  /** A reversal undone (refund failed, dispute won): the purchase's packs count again. Returns the packs restored. */
  async restorePurchaseInTx(tx: TransactionSql, purchaseId: string): Promise<string[]> {
    const rows = await tx.unsafe<{ pack_slug: string }[]>(
      `UPDATE auction_pack_entitlements SET revoked_at = NULL WHERE purchase_id = $1 AND revoked_at IS NOT NULL RETURNING pack_slug`,
      [purchaseId]
    );
    return rows.map((row) => row.pack_slug);
  },
};

/**
 * The packs a host may put on the table: every pack with the switch off; else the free ones plus those the host holds.
 * A guest (or nobody) holds nothing. A failed read throws: holding nothing would drop a pick the host paid for.
 */
export async function usableAuctionPacks(hostUserId: string | null, isGuest = false, tx?: TransactionSql): Promise<(slug: string) => boolean> {
  if (!auctionPacksPaidOn()) return () => true;
  const held = !hostUserId || isGuest ? new Set<string>()
    : tx ? await auctionPackEntitlementsRepo.heldByInTx(tx, hostUserId) : await auctionPackEntitlementsRepo.heldBy(hostUserId);
  return (slug) => isFreeAuctionPack(slug) || held.has(slug);
}

/** The paid packs a host holds, for the room's screen (empty with the switch off: nothing is locked then). */
export async function hostUnlockedAuctionPacks(hostUserId: string | null, isGuest = false): Promise<string[]> {
  if (!auctionPacksPaidOn() || !hostUserId || isGuest) return [];
  return [...(await auctionPackEntitlementsRepo.heldBy(hostUserId))].sort();
}
