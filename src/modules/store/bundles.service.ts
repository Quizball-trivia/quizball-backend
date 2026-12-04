import { z } from 'zod';
import { sql, type TransactionSql } from '../../db/index.js';
import type { Json } from '../../db/types.js';
import { AppError, ConflictError, ErrorCode, NotFoundError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { getRequestId } from '../../core/request-context.js';
import { itemMetaOf } from '../items/items.meta.js';
import { isSeason3ItemsEnabled, parseGameItemMetadata } from './game-items.js';
import { realMoneyRepo } from './real-money.repo.js';
import { storeRepo } from './store.repo.js';
import { applyWalletAdjustmentInTx, lockedWalletResponseInTx } from './store.service.js';
import { COIN_BUNDLE_PRODUCT_TYPE, type StoreProductRow, type StoreWalletResponse, type WalletStateRow } from './store.types.js';

// ---- Season 3 coin bundles (plan W2; catalogue 20261205160010) ----

const slugSchema = z.string().min(1).max(120);

/** A coin_bundle row's metadata. Its list price is the row's price_cents (coins); a line's value is its own price_cents. */
export const coinBundleMetadataSchema = z.object({
  season: z.number().int().positive(),
  /** Names the bundle; for a limited one also the store_chest_claims key base (the cash bundle's chestId). */
  bundleId: z.string().min(1).max(48).regex(/^[a-z0-9_-]+$/),
  /** 'account': one ever; 'season': one per account per season. Shared with the cash bundle of the same id. */
  limit: z.enum(['account', 'season']).optional(),
  contents: z.array(slugSchema).max(10),
  /** The buyer picks exactly one of these (a choice, never chance). */
  choice: z.object({ options: z.array(slugSchema).min(2).max(6) }).optional(),
});
export type CoinBundleMetadata = z.infer<typeof coinBundleMetadataSchema>;

/** The Season 3 items flag; sync and without a DB read, so the routes check it before sign-in. */
export const bundlesOn = (): boolean => isSeason3ItemsEnabled();
export const bundlesOff = () => new AppError('Bundles are off', 404, ErrorCode.FEATURE_DISABLED);

/** The claim key, the same formula as the cash bundles' (real-money.ts claimKeyOf), so both channels share one claim. */
export function bundleClaimKey(metadata: Pick<CoinBundleMetadata, 'bundleId' | 'limit' | 'season'>): string | null {
  if (!metadata.limit) return null;
  return metadata.limit === 'season' ? `${metadata.bundleId}_s${metadata.season}` : metadata.bundleId;
}

/** What the buyer pays: the list price scaled by the share of the bundle's value they don't own yet, rounded down. */
export function bundleCharge(listPrice: number, missingValue: number, fullValue: number): number {
  if (fullValue <= 0 || missingValue <= 0) return 0;
  return Math.floor((listPrice * missingValue) / fullValue);
}

export interface CoinBundleQuote {
  /** The picked option (null for a bundle without a pick). */
  choice: string | null;
  /** Every line this quote grants, at today's store prices. */
  fullValue: number;
  /** The lines this buyer doesn't own yet. */
  missingValue: number;
  /** Coins charged now; null when everything is already owned (not sold). */
  price: number | null;
}

export interface CoinBundleLine {
  slug: string;
  line: 'fixed' | 'option';
  type: string;
  name: Record<string, string>;
  game: string | null;
  slot: string | null;
  itemId: string | null;
  rarity: string | null;
  /** Its store price in coins (what it adds to the bundle's value). */
  value: number;
  owned: boolean;
}

export interface CoinBundleView {
  slug: string;
  bundleId: string;
  name: Record<string, string>;
  description: Record<string, string>;
  listPrice: number;
  limit: 'account' | 'season' | null;
  /** A once-only bundle already had (bought for coins or cash; a refunded cash purchase still counts). */
  claimed: boolean;
  /** A cash checkout of it is still open (bought before bundles moved to coins): not sold until it ends. */
  checkoutOpen: boolean;
  /** Fixed lines, then the options on offer. */
  lines: CoinBundleLine[];
  /** One quote per option on offer (null without a pick). */
  choices: CoinBundleQuote[] | null;
  /** The quote shown on the card: the option the buyer owns least of (the first such), or the bundle itself. */
  quote: CoinBundleQuote;
}

export interface CoinBundleReceipt {
  purchaseId: string;
  requestId: string;
  productSlug: string;
  productType: typeof COIN_BUNDLE_PRODUCT_TYPE;
  choice: string | null;
  coinsSpent: number;
  /** Product slug → units granted (the lines that were not owned). */
  granted: Record<string, number>;
  replayed: boolean;
}

type Q = typeof sql;
type LineVerdict = { ok: true } | { ok: false; error: AppError };

function invalid(product: Pick<StoreProductRow, 'slug'>, detail: string): AppError {
  return new AppError('Invalid coin bundle', 500, ErrorCode.INTERNAL_ERROR, { slug: product.slug, detail });
}

const unavailable = (product: Pick<StoreProductRow, 'slug'>, missing: string[]) =>
  new AppError('This bundle is not available right now', 409, ErrorCode.ITEM_UNAVAILABLE, { slug: product.slug, missing });

function parseBundle(product: StoreProductRow): CoinBundleMetadata {
  const parsed = coinBundleMetadataSchema.safeParse(product.metadata);
  if (!parsed.success) throw invalid(product, 'metadata');
  const data = parsed.data;
  const slugs = [...data.contents, ...(data.choice?.options ?? [])];
  if (slugs.length === 0) throw invalid(product, 'no lines');
  if (new Set(slugs).size !== slugs.length) throw invalid(product, 'duplicate line');
  if (!Number.isSafeInteger(product.price_cents) || product.price_cents <= 0 || product.currency !== 'coins') throw invalid(product, 'price');
  return data;
}

/**
 * Whether a line can be sold inside this bundle: an active cosmetic sold for coins, or one sold only through this bundle
 * (buyVia = its bundleId, e.g. the Season 3 Ball inside the Season Set, inactive on its own). Earned items never.
 */
function lineVerdict(product: StoreProductRow, metadata: CoinBundleMetadata, slug: string, row: StoreProductRow | undefined): LineVerdict {
  if (!row) return { ok: false, error: unavailable(product, [slug]) };
  if (row.type !== 'cosmetic' || !parseGameItemMetadata('cosmetic', row.metadata)) return { ok: false, error: invalid(product, `line ${slug}`) };
  if (!Number.isSafeInteger(row.price_cents) || row.price_cents <= 0) return { ok: false, error: invalid(product, `line price ${slug}`) };
  const meta = itemMetaOf(row.metadata);
  if (meta.acquire === 'earn') {
    return { ok: false, error: new AppError('This contains an item that is earned, not sold', 409, ErrorCode.EARN_ONLY, { slug: product.slug, item: slug }) };
  }
  if (meta.buyVia !== null) {
    if (meta.buyVia === metadata.bundleId) return { ok: true };
    logger.error({ slug: product.slug, item: slug, buyVia: meta.buyVia }, 'Coin bundle line is sold only through another bundle');
    return { ok: false, error: unavailable(product, [slug]) };
  }
  return row.is_active ? { ok: true } : { ok: false, error: unavailable(product, [slug]) };
}

/** The grant lines of a purchase: the fixed contents and the picked option (the pick is checked here). */
function grantSlugsFor(product: StoreProductRow, metadata: CoinBundleMetadata, choice: string | null): string[] {
  const options = metadata.choice?.options ?? [];
  if (options.length > 0) {
    if (!choice || !options.includes(choice)) {
      throw new AppError('Pick one of the options', 400, ErrorCode.VALIDATION_ERROR, { slug: product.slug, options });
    }
    return [...metadata.contents, choice];
  }
  if (choice) throw new AppError('This bundle has no options', 400, ErrorCode.VALIDATION_ERROR, { slug: product.slug });
  return [...metadata.contents];
}

/** The one pricing function: the quote shown and the charge debited both come from here. */
function quoteOf(listPrice: number, choice: string | null, lines: StoreProductRow[], owned: { has(id: string): boolean }): CoinBundleQuote {
  const fullValue = lines.reduce((sum, row) => sum + row.price_cents, 0);
  const missingValue = lines.reduce((sum, row) => sum + (owned.has(row.id) ? 0 : row.price_cents), 0);
  const charge = bundleCharge(listPrice, missingValue, fullValue);
  return { choice, fullValue, missingValue, price: missingValue > 0 ? charge : null };
}

const textOrNull = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);
const asRecord = (value: unknown): Record<string, unknown> => {
  const parsed = typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
};
const textMap = (value: unknown): Record<string, string> =>
  Object.fromEntries(Object.entries(asRecord(value)).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));

function lineView(row: StoreProductRow, line: 'fixed' | 'option', owned: boolean): CoinBundleLine {
  const meta = asRecord(row.metadata);
  return {
    slug: row.slug,
    line,
    type: row.type,
    name: textMap(row.name),
    game: textOrNull(meta.game),
    slot: textOrNull(meta.slot),
    itemId: textOrNull(meta.itemId),
    rarity: itemMetaOf(meta).rarity,
    value: row.price_cents,
    owned,
  };
}

const walletMinor = (wallet: Pick<WalletStateRow, 'coins' | 'coin_fraction_minor'>): number =>
  Number(wallet.coins) * 100 + Number(wallet.coin_fraction_minor ?? 0);

interface PriorReceiptRow {
  purchase_id: string;
  request_slug: string | null;
  amount_cents: number;
  product_slug: string;
  product_type: string;
  inventory_delta: unknown;
  metadata: unknown;
}

/** The completed coin purchase made with this request id, and its fulfilment log (what it granted, its pick). */
async function findPriorInTx(q: Q, userId: string, requestId: string): Promise<PriorReceiptRow | null> {
  const [row] = await q<PriorReceiptRow[]>`
    SELECT sp.id AS purchase_id, sp.request_slug, sp.amount_cents, p.slug AS product_slug, p.type AS product_type,
      l.inventory_delta, l.metadata
    FROM store_purchases sp
    JOIN store_products p ON p.id = sp.product_id
    LEFT JOIN LATERAL (
      -- insertTransactionLogInTx stores JSON as a string inside jsonb; unwrap either shape.
      SELECT CASE WHEN jsonb_typeof(x.inventory_delta) = 'string' THEN (x.inventory_delta #>> '{}')::jsonb ELSE x.inventory_delta END AS inventory_delta,
             CASE WHEN jsonb_typeof(x.metadata) = 'string' THEN (x.metadata #>> '{}')::jsonb ELSE x.metadata END AS metadata
      FROM store_transaction_logs x
      WHERE x.purchase_id = sp.id AND x.event_type = 'fulfillment_succeeded'
      ORDER BY x.created_at ASC
      LIMIT 1
    ) l ON true
    WHERE sp.user_id = ${userId} AND sp.request_id = ${requestId}
    LIMIT 1`;
  return row ?? null;
}

function grantedOf(raw: unknown): Record<string, number> {
  return Object.fromEntries(Object.entries(asRecord(raw)).filter((entry): entry is [string, number] => typeof entry[1] === 'number'));
}

export const bundlesService = {
  /** Every coin bundle on sale with this member's price (what they own is not charged), claims and open cash checkouts. */
  async listBundles(userId: string): Promise<{ bundles: CoinBundleView[] }> {
    if (!bundlesOn()) throw bundlesOff();
    const products = await sql<StoreProductRow[]>`
      SELECT * FROM store_products WHERE type = ${COIN_BUNDLE_PRODUCT_TYPE} AND is_active = true ORDER BY sort_order ASC, created_at ASC`;
    if (products.length === 0) return { bundles: [] };
    const parsed = products.flatMap((product) => {
      try {
        return [{ product, metadata: parseBundle(product) }];
      } catch (error) {
        logger.warn({ err: error, slug: product.slug }, 'Skipping coin bundle with invalid metadata');
        return [];
      }
    });
    const slugs = [...new Set(parsed.flatMap(({ metadata }) => [...metadata.contents, ...(metadata.choice?.options ?? [])]))];
    const [rows, claims] = await Promise.all([
      sql<StoreProductRow[]>`SELECT * FROM store_products WHERE slug = ANY(${slugs}::text[])`,
      sql<Array<{ chest_id: string; status: 'reserved' | 'granted' }>>`SELECT chest_id, status FROM store_chest_claims WHERE user_id = ${userId}`,
    ]);
    const bySlug = new Map(rows.map((row) => [row.slug, row]));
    const ownedRows = rows.length === 0 ? [] : await sql<Array<{ product_id: string }>>`
      SELECT product_id FROM user_inventory WHERE user_id = ${userId} AND product_id = ANY(${rows.map((row) => row.id)}::uuid[])`;
    const owned = new Set(ownedRows.map((row) => row.product_id));
    const claimBy = new Map(claims.map((claim) => [claim.chest_id, claim.status]));

    const bundles: CoinBundleView[] = [];
    for (const { product, metadata } of parsed) {
      const fixed = metadata.contents.map((slug) => ({ slug, verdict: lineVerdict(product, metadata, slug, bySlug.get(slug)) }));
      const blocked = fixed.find((entry) => !entry.verdict.ok);
      if (blocked) {
        logger.warn({ slug: product.slug, line: blocked.slug }, 'Skipping coin bundle with a line that is not on sale');
        continue;
      }
      // An option off sale is left out; the others stay on offer.
      const options = (metadata.choice?.options ?? []).filter((slug) => lineVerdict(product, metadata, slug, bySlug.get(slug)).ok);
      if (metadata.choice && options.length === 0) continue;
      const fixedRows = metadata.contents.map((slug) => bySlug.get(slug)!);
      const choices = metadata.choice ? options.map((slug) => quoteOf(product.price_cents, slug, [...fixedRows, bySlug.get(slug)!], owned)) : null;
      const quote = choices
        ? choices.reduce((best, next) => (next.missingValue > best.missingValue ? next : best))
        : quoteOf(product.price_cents, null, fixedRows, owned);
      const key = bundleClaimKey(metadata);
      const claim = key ? claimBy.get(key) : undefined;
      bundles.push({
        slug: product.slug,
        bundleId: metadata.bundleId,
        name: textMap(product.name),
        description: textMap(product.description),
        listPrice: product.price_cents,
        limit: metadata.limit ?? null,
        claimed: claim === 'granted',
        checkoutOpen: claim === 'reserved',
        lines: [
          ...fixedRows.map((row) => lineView(row, 'fixed', owned.has(row.id))),
          ...options.map((slug) => lineView(bySlug.get(slug)!, 'option', owned.has(bySlug.get(slug)!.id))),
        ],
        choices,
        quote,
      });
    }
    return { bundles };
  },

  /**
   * Buys a coin bundle, one transaction under the member's wallet lock (taken first; no other purchase row is locked
   * after it): a known request id replays its receipt (the same slug and pick only); then the pick, the lines, the
   * once-only claim (cash and coin share store_chest_claims: granted → already_claimed, reserved by an open cash
   * checkout → checkout_open), ownership (all owned → already_owned), the price against `maxPrice` (higher →
   * price_changed) and the funds (not_enough_coins), all before any write. Then the completed purchase row, the claim
   * under that purchase, the debit, the missing items, the log. Coins are never paid out.
   */
  async purchase(userId: string, productSlug: string, input: { requestId: string; maxPrice: number; choice?: string | null }): Promise<{ wallet: StoreWalletResponse; receipt: CoinBundleReceipt }> {
    if (!bundlesOn()) throw bundlesOff();
    const requestId = input.requestId.toLowerCase();
    const choice = input.choice ?? null;
    let productForLog: StoreProductRow | null = null;
    try {
      return await sql.begin(async (tx: TransactionSql) => {
        const q = tx as unknown as Q;
        const locked = await storeRepo.getWalletForUpdateInTx(tx, userId);
        if (!locked) throw new NotFoundError('User not found');

        const prior = await findPriorInTx(q, userId, requestId);
        if (prior) {
          const priorChoice = textOrNull(asRecord(prior.metadata).choice);
          if (prior.product_type !== COIN_BUNDLE_PRODUCT_TYPE || (prior.request_slug ?? prior.product_slug) !== productSlug || priorChoice !== choice) {
            throw new AppError('This purchase request id was already used for another purchase', 409, ErrorCode.REQUEST_ID_REUSED, { requestId, productSlug });
          }
          return {
            wallet: await lockedWalletResponseInTx(tx, userId, locked),
            receipt: { purchaseId: prior.purchase_id, requestId, productSlug, productType: COIN_BUNDLE_PRODUCT_TYPE, choice, coinsSpent: prior.amount_cents, granted: grantedOf(prior.inventory_delta), replayed: true },
          };
        }

        // The bundle and its lines FOR SHARE until commit: what is charged and granted is one catalogue state.
        const [product] = await q<StoreProductRow[]>`SELECT * FROM store_products WHERE slug = ${productSlug} FOR SHARE`;
        if (!product || product.type !== COIN_BUNDLE_PRODUCT_TYPE || !product.is_active) throw new NotFoundError('Store product not found');
        productForLog = product;
        const metadata = parseBundle(product);
        const grantSlugs = grantSlugsFor(product, metadata, choice);
        const rows = await storeRepo.getProductsBySlugsInTx(tx, grantSlugs, { forShare: true });
        const bySlug = new Map(rows.map((row) => [row.slug, row]));
        for (const slug of grantSlugs) {
          const verdict = lineVerdict(product, metadata, slug, bySlug.get(slug));
          if (!verdict.ok) throw verdict.error;
        }

        const claimKey = bundleClaimKey(metadata);
        if (claimKey) {
          const claim = await realMoneyRepo.getChestClaimInTx(tx, userId, claimKey, true);
          if (claim?.status === 'granted') {
            throw new AppError('This can be bought once', 409, ErrorCode.ALREADY_CLAIMED, { slug: product.slug, limit: metadata.limit });
          }
          if (claim?.status === 'reserved') {
            throw new ConflictError('A checkout for this is still open', { reason: 'checkout_open', slug: product.slug });
          }
        }

        const lines = grantSlugs.map((slug) => bySlug.get(slug)!);
        // Locked in product-id order, as every inventory writer does.
        const owned = await realMoneyRepo.lockInventoryInTx(tx, userId, lines.map((row) => row.id));
        const quote = quoteOf(product.price_cents, choice, lines, owned);
        if (quote.price === null) throw new AppError('You already own everything in this bundle', 409, ErrorCode.ALREADY_OWNED, { slug: product.slug });
        if (quote.price <= 0) throw invalid(product, 'charge');
        const price = quote.price;
        if (price > input.maxPrice) {
          throw new AppError('The price changed', 409, ErrorCode.PRICE_CHANGED, { slug: product.slug, price, maxPrice: input.maxPrice });
        }
        if (locked.coins < price) {
          throw new AppError('Not enough coins for this bundle', 400, ErrorCode.NOT_ENOUGH_COINS, { slug: product.slug, price });
        }

        const purchase = await storeRepo.createCompletedPurchaseInTx(tx, {
          userId,
          productId: product.id,
          amountCents: price,
          currency: 'coins',
          requestId,
          requestSlug: product.slug,
        });
        if (claimKey) {
          const [claimed] = await q<Array<{ user_id: string }>>`
            INSERT INTO store_chest_claims (user_id, chest_id, purchase_id, status) VALUES (${userId}, ${claimKey}, ${purchase.id}, 'granted')
            ON CONFLICT (user_id, chest_id) DO NOTHING RETURNING user_id`;
          if (!claimed) throw new ConflictError('Purchase changed, try again', { slug: product.slug });
        }
        await applyWalletAdjustmentInTx(tx, userId, { coinsDelta: -price, ticketsDelta: 0, insufficientCoinsMessage: 'Not enough coins for this bundle' });
        const granted: Record<string, number> = {};
        for (const row of [...lines].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
          if (owned.has(row.id)) continue;
          await storeRepo.upsertInventoryInTx(tx, userId, row.id, 1);
          granted[row.slug] = 1;
        }
        const after = await storeRepo.getWalletForUpdateInTx(tx, userId);
        if (!after) throw new NotFoundError('User not found');
        await storeRepo.insertTransactionLogInTx(tx, {
          eventType: 'fulfillment_succeeded',
          outcome: 'success',
          purchaseId: purchase.id,
          userId,
          productId: product.id,
          // The wallet's real movement (the coin debt trigger acts on gains only, but this never assumes it).
          coinsDeltaMinor: walletMinor(after) - walletMinor(locked),
          inventoryDelta: granted,
          reason: 'coin_bundle_purchase',
          requestId: getRequestId(),
          metadata: {
            productSlug: product.slug,
            productType: product.type,
            currency: 'coins',
            purchaseRequestId: requestId,
            choice,
            listPrice: product.price_cents,
            fullValue: quote.fullValue,
            missingValue: quote.missingValue,
            price,
            claimKey,
            owned: lines.filter((row) => owned.has(row.id)).map((row) => row.slug),
          } as unknown as Json,
        });
        return {
          wallet: await lockedWalletResponseInTx(tx, userId, after),
          receipt: { purchaseId: purchase.id, requestId, productSlug: product.slug, productType: COIN_BUNDLE_PRODUCT_TYPE, choice, coinsSpent: price, granted, replayed: false },
        };
      });
    } catch (error) {
      const product = productForLog as StoreProductRow | null;
      await storeRepo.insertTransactionLog({
        eventType: 'fulfillment_failed',
        outcome: 'failure',
        userId,
        productId: product?.id ?? null,
        coinsDelta: 0,
        reason: 'coin_bundle_purchase',
        errorCode: error instanceof AppError ? error.code : null,
        errorMessage: error instanceof Error ? error.message : 'Unknown error',
        requestId: getRequestId(),
        metadata: { productSlug, productType: COIN_BUNDLE_PRODUCT_TYPE, currency: 'coins', purchaseRequestId: requestId, choice } as unknown as Json,
      }).catch(() => undefined);
      throw error;
    }
  },
};
