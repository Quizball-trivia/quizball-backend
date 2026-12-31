import { checkoutConfigured, verifyStripeAccount } from './stripe-mode.js';
import { z } from 'zod';
import type Stripe from 'stripe';
import { sql, type TransactionSql } from '../../db/index.js';
import type { Json } from '../../db/types.js';
import { config } from '../../core/config.js';
import { AppError, BadRequestError, ErrorCode, ExternalServiceError, NotFoundError } from '../../core/errors.js';
import { russianPlural } from '../../core/i18n.js';
import { logger } from '../../core/logger.js';
import { getRequestId } from '../../core/request-context.js';
import { storeRepo } from './store.repo.js';
import { notificationsService } from '../notifications/notifications.service.js';
import { stripe } from './stripe.js';
import { COIN_MINOR_SCALE, coinPartsToDisplay } from './coin-amount.js';
import {
  isGameItemProductType,
  isLegacyProductType,
  isSeason3ItemsEnabled,
  parseGameItemMetadata,
  planGameItemPurchaseInTx,
} from './game-items.js';
import type { PurchaseReceiptRow } from './store.repo.js';
import { roadForSeason } from '../season-road/road.definitions.js';
import { roadItemsLive } from '../season-road/season-road.flags.js';
import {
  buildSeasonPassQuoteInTx, claimKeyOf, parseChest, type RealMoneyGrantResult, chestMetadataSchema,
  isAuctionPackRow, isQuotedRealMoneyRow, isSeason3CoinPackRow, isSeason3RealMoneyRow, isSeasonPassRow, isStarPackRow,
  buildChestQuoteInTx, nothingInside, season3CoinPackMetadataSchema, starPackCoinPrice,
} from './real-money.js';
import { announceAuctionPacksChanged } from '../auction/v2/auction2.pack-access.js';
import { realMoneyRepo, type RealMoneyPurchaseRow } from './real-money.repo.js';
import { itemMetaOf } from '../items/items.meta.js';
import type { CheckoutLocale } from './checkout-locales.js';
import { assertRealMoneyEnabled, isRealMoneyEnabled, realMoneyService, type CapturedPayment, type PaymentReceived, type PricingInput } from './real-money.service.js';
import {
  avatarMetadataSchema,
  chanceCardMetadataSchema,
  coinPackMetadataSchema,
  type DevGrantSelfBody,
  i18nMapSchema,
  manualInventoryGrantSchema,
  type ListStoreTransactionsQuery,
} from './store.schemas.js';
import type {
  GameItemProductType,
  ManualAdjustmentInput,
  ManualAdjustmentResult,
  ProductMetadata,
  StoreInventoryItemResponse,
  StoreProductResponse,
  StorePurchaseReceipt,
  StorePurchaseRow,
  StoreProductRow,
  StoreTransactionLogRow,
  StoreWalletResponse,
  WalletRow,
} from './store.types.js';
import { RETIRED_PRODUCT_TYPES } from './store.types.js';

const manualAdjustmentLogMetadataSchema = z.object({
  walletAfter: z.object({
    coins: z.number().finite().nonnegative(),
    coinDebt: z.number().finite().nonnegative().optional(),
  }),
  inventoryApplied: z.array(manualInventoryGrantSchema),
});

function walletFromAdjustmentSnapshot(snapshot: { coins: number; coinDebt?: number }): StoreWalletResponse {
  const wallet = buildWalletResponse({
    coins: snapshot.coins,
    coin_debt_minor: Math.round((snapshot.coinDebt ?? 0) * COIN_MINOR_SCALE),
  });
  // A receipt written with Season 3 items off never saw the debt; report it as unknown, not zero.
  if (snapshot.coinDebt === undefined) delete wallet.coinDebt;
  return wallet;
}

// Web bundles and phone tabs cached before tickets were removed still read these
// fields and block ranked below 1 ticket, so every wallet reports a full,
// unbuyable balance until those clients are gone.
const LEGACY_CLIENT_TICKET_FIELDS = {
  tickets: 5,
  ticketPurchaseCooldown: { canBuy: false, nextAvailableAt: null, remainingSeconds: 0, ticketsRemainingInWindow: 0 },
  ticketsEnabled: false,
} as const;

export function buildWalletResponse(
  wallet: Pick<WalletRow, 'coins' | 'coin_fraction_minor' | 'coin_debt_minor'>
): StoreWalletResponse {
  const response: StoreWalletResponse = {
    coins: wallet.coin_fraction_minor == null ? wallet.coins : coinPartsToDisplay(wallet.coins, wallet.coin_fraction_minor),
    ...LEGACY_CLIENT_TICKET_FIELDS,
    ticketPurchaseCooldown: { ...LEGACY_CLIENT_TICKET_FIELDS.ticketPurchaseCooldown },
  };
  // Season 3 only: with Items off the legacy wallet shape stays exactly as it was.
  if (isSeason3ItemsEnabled()) response.coinDebt = Number(wallet.coin_debt_minor ?? 0) / COIN_MINOR_SCALE;
  return response;
}

function ticketPackUnavailable(product: Pick<StoreProductRow, 'slug'>): AppError {
  return new AppError('This item is not available right now', 409, ErrorCode.ITEM_UNAVAILABLE, { slug: product.slug });
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }
  return 'Unknown error';
}

function getErrorCode(error: unknown): string | null {
  if (error instanceof AppError) return error.code;
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const raw = (error as { code: unknown }).code;
    if (typeof raw === 'string') return raw;
  }
  return null;
}

function parseI18nField(value: unknown): Record<string, string> {
  const parsed = i18nMapSchema.safeParse(value);
  if (!parsed.success) return {};
  return parsed.data;
}

function parseProductMetadataByType(
  productType: StoreProductRow['type'],
  rawMetadata: unknown,
  context: { productId: string; slug: string }
): ProductMetadata {
  switch (productType) {
    case 'coin_pack': {
      const parsed = coinPackMetadataSchema.safeParse(rawMetadata);
      if (!parsed.success) {
        throw new AppError(
          'Invalid coin pack metadata',
          500,
          ErrorCode.INTERNAL_ERROR,
          context
        );
      }
      return parsed.data;
    }
    case 'avatar': {
      const parsed = avatarMetadataSchema.safeParse(rawMetadata);
      if (!parsed.success) {
        throw new AppError(
          'Invalid avatar metadata',
          500,
          ErrorCode.INTERNAL_ERROR,
          context
        );
      }
      return parsed.data;
    }
    case 'chance_card': {
      const parsed = chanceCardMetadataSchema.safeParse(rawMetadata);
      if (!parsed.success) {
        throw new AppError(
          'Invalid chance card metadata',
          500,
          ErrorCode.INTERNAL_ERROR,
          context
        );
      }
      return parsed.data;
    }
    default:
      throw new AppError('Unsupported product type', 500, ErrorCode.INTERNAL_ERROR, {
        productId: context.productId,
        productType: productType,
      });
  }
}

function parseProductMetadata(product: StoreProductRow): ProductMetadata {
  return parseProductMetadataByType(
    product.type,
    product.metadata,
    { productId: product.id, slug: product.slug }
  );
}

function toStoreProductResponse(row: StoreProductRow, metadata: ProductMetadata = parseProductMetadata(row)): StoreProductResponse {
  return {
    id: row.id,
    slug: row.slug,
    type: row.type,
    name: parseI18nField(row.name),
    description: parseI18nField(row.description),
    priceCents: row.price_cents,
    currency: row.currency,
    metadata,
  };
}

/**
 * The metadata a reader may show for this product, or null to skip the row. The legacy types stay strict (a
 * malformed row still fails loudly); game items are shown only under SEASON3_ITEMS_ENABLED and skipped when malformed;
 * an unknown type (a newer backend's row) is skipped — one row must never take the whole listing down.
 */
function visibleProductMetadata(
  type: string,
  rawMetadata: unknown,
  context: { productId: string; slug: string }
): ProductMetadata | null {
  // Season 3 replaces the legacy coin packs with its own (metadata.season 3) and adds chests; one set at a time.
  if (type === 'coin_pack' && isSeason3CoinPackRow({ type, metadata: rawMetadata as Json })) {
    if (!isSeason3ItemsEnabled()) return null;
    const parsed = season3CoinPackMetadataSchema.safeParse(rawMetadata);
    if (!parsed.success) logger.warn({ ...context, productType: type }, 'Skipping Season 3 coin pack with invalid metadata');
    return parsed.success ? parsed.data : null;
  }
  if (type === 'chest') {
    if (!isSeason3ItemsEnabled()) return null;
    const parsed = chestMetadataSchema.safeParse(rawMetadata);
    if (!parsed.success) logger.warn({ ...context, productType: type }, 'Skipping chest with invalid metadata');
    return parsed.success ? (parsed.data as unknown as ProductMetadata) : null;
  }
  if ((RETIRED_PRODUCT_TYPES as readonly string[]).includes(type)) return null;
  if (isLegacyProductType(type)) return parseProductMetadataByType(type, rawMetadata, context);
  if (isGameItemProductType(type)) {
    if (!isSeason3ItemsEnabled()) return null;
    const metadata = parseGameItemMetadata(type, rawMetadata);
    if (!metadata) logger.warn({ ...context, productType: type }, 'Skipping game item with invalid metadata');
    return metadata;
  }
  logger.warn({ ...context, productType: type }, 'Skipping store product of an unknown type');
  return null;
}

function freezeAll(value: unknown): void {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return;
  Object.freeze(value);
  Object.values(value).forEach(freezeAll);
}

/** Several times the catalogue: products taken out of it do not stay for ever. */
const MAX_READ_PRODUCTS = 2_000;
/** Products as last read, by id, each with the row it was read from: every visitor asks for the same few hundred. */
const readProducts = new Map<string, { row: StoreProductRow; items: boolean; from: string; item: StoreProductResponse }>();

function toVisibleProductResponse(row: StoreProductRow): StoreProductResponse | null {
  const items = isSeason3ItemsEnabled();
  const held = readProducts.get(row.id);
  // The repository gives the same row object until the row changes.
  if (held && held.row === row && held.items === items && Object.isFrozen(row)) return { ...held.item };
  const from = JSON.stringify([items, row]);
  if (held?.from === from) {
    held.row = row;
    return { ...held.item };
  }
  const item = readProduct(row);
  // One that is skipped or refused is read again each time: it must keep saying so in the log.
  if (item) {
    // Shared by everyone who asks: what is inside may not be changed, only replaced.
    for (const part of [item.name, item.description, item.metadata]) freezeAll(part);
    if (readProducts.size >= MAX_READ_PRODUCTS) readProducts.clear();
    readProducts.set(row.id, { row, items, from, item });
  }
  return item && { ...item };
}

function readProduct(row: StoreProductRow): StoreProductResponse | null {
  const metadata = visibleProductMetadata(row.type, row.metadata, { productId: row.id, slug: row.slug });
  if (!metadata) return null;
  return toStoreProductResponse(row, metadata);
}

function toReceipt(row: PurchaseReceiptRow, replayed: boolean): StorePurchaseReceipt {
  const delta = row.inventory_delta;
  const granted: Record<string, number> = {};
  if (delta && typeof delta === 'object' && !Array.isArray(delta)) {
    for (const [slug, quantity] of Object.entries(delta)) {
      if (typeof quantity === 'number') granted[slug] = quantity;
    }
  }
  return {
    purchaseId: row.purchase_id,
    requestId: row.request_id,
    productSlug: row.request_slug ?? row.product_slug,
    productType: row.product_type,
    coinsSpent: row.amount_cents,
    granted,
    replayed,
  };
}

function appendCheckoutSessionId(url: string): string {
  const parsed = new URL(url);
  parsed.searchParams.set('session_id', '{CHECKOUT_SESSION_ID}');
  return parsed.toString();
}

function isPgUniqueViolation(error: unknown): error is { code: string } {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as { code: unknown }).code === '23505';
}

function toStoreTransactionLogResponse(row: StoreTransactionLogRow) {
  const coinsDeltaMinor = row.coins_delta_minor == null ? row.coins_delta * 100 : Number(row.coins_delta_minor);
  if (!Number.isSafeInteger(coinsDeltaMinor)) throw new AppError("Store transaction coin delta exceeds the safe API range", 500);
  return {
    id: row.id,
    eventType: row.event_type,
    outcome: row.outcome,
    purchaseId: row.purchase_id,
    userId: row.user_id,
    actorUserId: row.actor_user_id,
    productId: row.product_id,
    stripeCheckoutId: row.stripe_checkout_id,
    stripePaymentIntent: row.stripe_payment_intent,
    coinsDelta: row.coins_delta,
    coinsDeltaMinor,
    coinsDeltaExact: coinsDeltaMinor / 100,
    ticketsDelta: row.tickets_delta,
    inventoryDelta: row.inventory_delta,
    reason: row.reason,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    requestId: row.request_id,
    metadata: row.metadata,
    idempotencyKey: row.idempotency_key,
    createdAt: row.created_at,
  };
}

function buildCoinPurchaseFailureContext(
  product: StoreProductRow | null,
  fallbackSlug: string
): {
  productId: string | null;
  coinsDelta: number;
  productSlug: string;
  productType: StoreProductRow['type'] | null;
} {
  if (!product) {
    return {
      productId: null,
      coinsDelta: 0,
      productSlug: fallbackSlug,
      productType: null,
    };
  }

  return {
    productId: product.id,
    coinsDelta: product.type === 'coin_pack' ? 0 : isSeasonPassRow(product) ? -config.SEASON_PASS_PRICE_COINS : isStarPackRow(product) ? -(starPackCoinPrice(product) ?? 0) : -product.price_cents,
    productSlug: product.slug,
    productType: product.type,
  };
}

export async function applyWalletAdjustmentInTx(
  tx: TransactionSql,
  userId: string,
  adjustments: {
    coinsDelta: number;
    insufficientCoinsMessage?: string;
  }
): Promise<StoreWalletResponse> {
  const wallet = await storeRepo.getWalletForUpdateInTx(tx, userId);
  if (!wallet) {
    throw new NotFoundError('User not found');
  }

  const nextCoins = wallet.coins + adjustments.coinsDelta;
  if (nextCoins < 0) {
    throw new BadRequestError(
      adjustments.insufficientCoinsMessage ?? 'Not enough coins for this purchase'
    );
  }

  const updated = await storeRepo.setCoinsInTx(tx, userId, nextCoins);
  if (!updated) {
    throw new NotFoundError('User not found');
  }
  return buildWalletResponse(updated);
}

export interface GameItemQuote {
  slug: string;
  type: GameItemProductType;
  listPrice: number;
  price: number;
  worth: number;
  owned: boolean;
  grants: Array<{ slug: string; quantity: number }>;
}

/**
 * Buys a game item in the purchase transaction (wallet row already locked by the intent check): price and grants come
 * from planGameItemPurchaseInTx, so a bundle charges only the children not owned yet. The intent id and slug are stored on the purchase row for replays.
 */
async function purchaseGameItemInTx(
  tx: TransactionSql,
  userId: string,
  product: StoreProductRow & { type: GameItemProductType },
  requestId: string,
  maxPrice?: number
): Promise<{ wallet: StoreWalletResponse; receipt: StorePurchaseReceipt }> {
  const plan = await planGameItemPurchaseInTx(tx, userId, product, { lock: true });
  if (maxPrice !== undefined && plan.price > maxPrice) {
    throw new AppError('The price changed', 409, ErrorCode.PRICE_CHANGED, { slug: product.slug, price: plan.price, maxPrice });
  }
  const wallet = await applyWalletAdjustmentInTx(tx, userId, {
    coinsDelta: -plan.price,
    insufficientCoinsMessage: 'Not enough coins for this purchase',
  });
  const granted: Record<string, number> = {};
  for (const grant of plan.grants) {
    await storeRepo.upsertInventoryInTx(tx, userId, grant.product.id, grant.quantity);
    granted[grant.product.slug] = (granted[grant.product.slug] ?? 0) + grant.quantity;
  }
  const purchase = await storeRepo.createCompletedPurchaseInTx(tx, {
    userId,
    productId: product.id,
    amountCents: plan.price,
    currency: 'coins',
    requestId,
    requestSlug: product.slug,
  });
  await storeRepo.insertTransactionLogInTx(tx, {
    eventType: 'fulfillment_succeeded',
    outcome: 'success',
    purchaseId: purchase.id,
    userId,
    productId: product.id,
    coinsDelta: -plan.price,
    inventoryDelta: granted,
    reason: 'coin_purchase',
    requestId: getRequestId(),
    metadata: {
      productSlug: product.slug,
      productType: product.type,
      currency: 'coins',
      purchaseRequestId: requestId,
      worth: plan.worth,
    } as unknown as Json,
  });
  return {
    wallet,
    receipt: {
      purchaseId: purchase.id,
      requestId,
      productSlug: product.slug,
      productType: product.type,
      coinsSpent: plan.price,
      granted,
      replayed: false,
    },
  };
}

/**
 * Notify a user about coins they received via an admin adjustment.
 * Best-effort: the wallet change has already committed; a notification failure
 * must not surface to the caller.
 */
async function notifyWalletChange(
  userId: string,
  change: { coinsDelta: number; reason: string }
): Promise<void> {
  const parts: string[] = [];
  const partsKa: string[] = [];
  const partsRu: string[] = [];
  const partsPt: string[] = [];
  const partsDe: string[] = [];
  const partsFr: string[] = [];
  const partsId: string[] = [];
  const partsAr: string[] = [];
  const partsIt: string[] = [];
  const partsEl: string[] = [];
  const partsEs: string[] = [];
  const partsTr: string[] = [];
  if (change.coinsDelta !== 0) {
    parts.push(`${change.coinsDelta > 0 ? '+' : ''}${change.coinsDelta} coins`);
    partsKa.push(`${change.coinsDelta > 0 ? '+' : ''}${change.coinsDelta} მონეტა`);
    partsRu.push(`${change.coinsDelta > 0 ? '+' : ''}${change.coinsDelta} ${russianPlural(change.coinsDelta, 'монета', 'монеты', 'монет')}`);
    partsPt.push(`${change.coinsDelta > 0 ? '+' : ''}${change.coinsDelta} ${Math.abs(change.coinsDelta) === 1 ? 'moeda' : 'moedas'}`);
    partsDe.push(`${change.coinsDelta > 0 ? '+' : ''}${change.coinsDelta} ${Math.abs(change.coinsDelta) === 1 ? 'Münze' : 'Münzen'}`);
    partsFr.push(`${change.coinsDelta > 0 ? '+' : ''}${change.coinsDelta} ${Math.abs(change.coinsDelta) === 1 ? 'pièce' : 'pièces'}`);
    partsId.push(`${change.coinsDelta > 0 ? '+' : ''}${change.coinsDelta} koin`);
    partsAr.push(`عملة: ${change.coinsDelta > 0 ? '+' : ''}${change.coinsDelta}`);
    partsIt.push(`${change.coinsDelta > 0 ? '+' : ''}${change.coinsDelta} ${Math.abs(change.coinsDelta) === 1 ? 'moneta' : 'monete'}`);
    partsEl.push(`${change.coinsDelta > 0 ? '+' : ''}${change.coinsDelta} ${Math.abs(change.coinsDelta) === 1 ? 'νόμισμα' : 'νομίσματα'}`);
    partsEs.push(`${change.coinsDelta > 0 ? '+' : ''}${change.coinsDelta} ${Math.abs(change.coinsDelta) === 1 ? 'moneda' : 'monedas'}`);
    partsTr.push(`${change.coinsDelta > 0 ? '+' : ''}${change.coinsDelta} jeton`);
  }
  if (parts.length === 0) return;

  try {
    await notificationsService.notify(userId, {
      type: 'points_adjustment',
      title: { en: 'Your wallet was updated', es: 'Tu saldo se actualizó', tr: 'Bakiyen güncellendi', ka: 'შენი საფულე განახლდა', ru: 'Твой кошелёк обновлён', pt: 'Sua carteira foi atualizada', de: 'Dein Guthaben wurde aktualisiert', id: "Dompetmu telah diperbarui", ar: "تم تحديث محفظتك", it: 'Il tuo saldo è stato aggiornato', fr: 'Ton solde a été mis à jour', el: 'Το πορτοφόλι σου ενημερώθηκε' },
      body: { en: `You received ${parts.join(' and ')}.`, es: `Recibiste ${partsEs.join(' y ')}.`, tr: `Aldıkların: ${partsTr.join(' ve ')}.`, ka: `მიიღე ${partsKa.join(' და ')}.`, ru: `Изменение баланса: ${partsRu.join(' и ')}.`, pt: `Você recebeu ${partsPt.join(' e ')}.`, de: `Du hast ${partsDe.join(' und ')} erhalten.`, id: `Kamu menerima ${partsId.join(' dan ')}.`, ar: `${partsAr.join('، ')}.`, it: `Hai ricevuto ${partsIt.join(' e ')}.`, fr: `Tu as reçu ${partsFr.join(' et ')}.`, el: `Έλαβες ${partsEl.join(' και ')}.` },
      data: { coinsDelta: change.coinsDelta, reason: change.reason },
    });
  } catch (err) {
    logger.warn({ err, userId }, 'Failed to send wallet-change notification');
  }
}

// Use the same per-season claim and grant history as old Stripe passes. The wallet lock serializes
// retries with level rewards. Any failed grant rolls back the debit, receipt and claim together.
async function buySeasonPassInTx(tx: TransactionSql, userId: string, product: StoreProductRow, maxPrice?: number) {
  const price = config.SEASON_PASS_PRICE_COINS;
  const key = claimKeyOf(product);
  if (!roadItemsLive() || !key || !price) throw new NotFoundError('Season Pass unavailable');
  if (!maxPrice || price > maxPrice) throw new AppError('The price changed', 409, ErrorCode.PRICE_CHANGED);
  const wallet = await storeRepo.getWalletForUpdateInTx(tx, userId);
  if (!wallet) throw new NotFoundError('User not found');
  const [current] = await tx.unsafe<{ number: number }[]>(
    'SELECT number FROM seasons WHERE starts_at <= now() AND (ends_at IS NULL OR ends_at > now()) ORDER BY starts_at DESC LIMIT 1'
  );
  if (!current || roadForSeason(current.number)?.season !== parseChest(product).season) {
    throw new NotFoundError('Season Pass unavailable');
  }
  if (await realMoneyRepo.getChestClaimInTx(tx, userId, key, true)) {
    throw new AppError('Season Pass already claimed or reserved', 409, ErrorCode.ALREADY_CLAIMED);
  }
  const quote = await buildSeasonPassQuoteInTx(tx, userId, product, { coins: price });
  if (!quote.items.length) throw new AppError('All items already owned', 409, ErrorCode.ALREADY_OWNED);
  if (wallet.coins < price) throw new AppError('Not enough coins', 400, ErrorCode.NOT_ENOUGH_COINS);
  const walletAfter = await applyWalletAdjustmentInTx(tx, userId, { coinsDelta: -price });
  const purchase = await storeRepo.createCompletedPurchaseInTx(tx, {
    userId, productId: product.id, amountCents: price, currency: 'coins',
  });
  if (!await realMoneyRepo.reserveChestClaimInTx(tx, userId, key, purchase.id, null)
    || !await realMoneyRepo.grantChestClaimInTx(tx, purchase.id)) {
    throw new AppError('Season Pass already claimed', 409, ErrorCode.ALREADY_CLAIMED);
  }
  const items: RealMoneyGrantResult['items'] = [];
  for (const { slug, productId, type, quantity } of quote.items) {
    await storeRepo.upsertInventoryInTx(tx, userId, productId, quantity);
    items.push({ slug, productId, type, quantity });
  }
  const grant: RealMoneyGrantResult = { items, coins: 0, totalCoins: 0, converted: [] };
  await tx.unsafe('UPDATE store_purchases SET grant_quote = $2, grant_result = $3 WHERE id = $1', [
    purchase.id, tx.json(quote as unknown as Json), tx.json(grant as unknown as Json),
  ]);
  await storeRepo.insertTransactionLogInTx(tx, {
    eventType: 'fulfillment_succeeded', outcome: 'success', purchaseId: purchase.id, userId, productId: product.id,
    coinsDelta: -price, inventoryDelta: Object.fromEntries(items.map(item => [item.slug, item.quantity])),
    reason: 'season_pass_coins', requestId: getRequestId(), metadata: { productSlug: product.slug, currency: 'coins' },
  });
  return { wallet: walletAfter };
}

/**
 * A Star Pack for coins (owner 12-31): the whole look for one price, once per account. The wallet row is already locked
 * by the intent check, and the pack's claim becomes this purchase's: a payment for it still open on Stripe is a duplicate
 * and is refunded, and what the pack holds later never sells it to them again.
 */
async function buyStarPackInTx(
  tx: TransactionSql,
  userId: string,
  listed: StoreProductRow,
  requestId: string,
  maxPrice?: number
): Promise<{ wallet: StoreWalletResponse; receipt: StorePurchaseReceipt }> {
  // Held until commit with its items (the quote locks those), so a change of price or contents cannot land in between.
  const [product] = await storeRepo.getProductsBySlugsInTx(tx, [listed.slug], { forShare: true });
  const price = product?.is_active ? starPackCoinPrice(product) : null;
  if (!product || price === null) {
    throw new AppError('This item is not available right now', 409, ErrorCode.ITEM_UNAVAILABLE, { slug: listed.slug });
  }
  // Leaves out what is owned. The tier only names a price in money, which nobody pays here.
  const quote = await buildChestQuoteInTx(tx, userId, product, 'standard', null);
  if (nothingInside(quote)) throw new AppError('You already own this', 409, ErrorCode.ALREADY_OWNED, { slug: product.slug });
  // Bought for money and refunded: never sold to them again, as the list says (`claimRefunded`).
  const key = claimKeyOf(product);
  if (key && (await realMoneyRepo.getChestClaimInTx(tx, userId, key, true))?.status === 'granted') {
    throw new AppError('This can be bought once', 409, ErrorCode.ALREADY_CLAIMED, { slug: product.slug });
  }
  if (maxPrice !== undefined && price > maxPrice) {
    throw new AppError('The price changed', 409, ErrorCode.PRICE_CHANGED, { slug: product.slug, price, maxPrice });
  }
  const wallet = await applyWalletAdjustmentInTx(tx, userId, { coinsDelta: -price });
  const granted: Record<string, number> = {};
  // In product-id order, like every other writer of the inventory.
  for (const item of [...quote.items].sort((a, b) => (a.productId < b.productId ? -1 : 1))) {
    await storeRepo.upsertInventoryInTx(tx, userId, item.productId, item.quantity);
    granted[item.slug] = item.quantity;
  }
  const purchase = await storeRepo.createCompletedPurchaseInTx(tx, {
    userId, productId: product.id, amountCents: price, currency: 'coins', requestId, requestSlug: product.slug,
  });
  if (key && (await realMoneyRepo.recordHonouredChestClaimInTx(tx, userId, key, purchase.id)).purchase_id !== purchase.id) {
    throw new AppError('This can be bought once', 409, ErrorCode.ALREADY_CLAIMED, { slug: product.slug });
  }
  await storeRepo.insertTransactionLogInTx(tx, {
    eventType: 'fulfillment_succeeded', outcome: 'success', purchaseId: purchase.id, userId, productId: product.id,
    coinsDelta: -price, inventoryDelta: granted, reason: 'coin_purchase', requestId: getRequestId(),
    metadata: { productSlug: product.slug, productType: product.type, currency: 'coins', purchaseRequestId: requestId } as unknown as Json,
  });
  return {
    wallet,
    receipt: { purchaseId: purchase.id, requestId, productSlug: product.slug, productType: product.type, coinsSpent: price, granted, replayed: false },
  };
}

export const storeService = {
  async listProducts(nativeCatalogue?: ReadonlySet<string>): Promise<{ items: StoreProductResponse[] }> {
    const rows = await storeRepo.listActiveProducts();
    return {
      items: rows.flatMap((row) => {
        // Season 3 cash products (its coin packs and chests) are listed only while the cash switch is on. Nothing else
        // is touched by the cash switch. Ticket packs were removed; old rows stay only for purchase history.
        if (isSeasonPassRow(row) || (isSeason3RealMoneyRow(row) && (nativeCatalogue ? !nativeCatalogue.has(row.slug) : !isRealMoneyEnabled()))) return [];
        if (row.type === 'ticket_pack') return [];
        // Auction packs are sold from the Auction room and the Auction packs endpoints, never from this list.
        if (isAuctionPackRow(row)) return [];
        // Star Packs have their own endpoint: dozens of rows no other page needs.
        if (isStarPackRow(row)) return [];
        if (row.type === 'coin_pack' && isSeason3ItemsEnabled() && !isSeason3CoinPackRow(row)) return [];
        if (isSeason3ItemsEnabled() && (row.type === 'cosmetic' || row.type === 'avatar')) {
          // Not for coins (earned, or inside a cash product): never listed with a price. The Earn row lists them.
          const meta = itemMetaOf(row.metadata);
          if (meta.acquire === 'earn' || meta.buyVia !== null) return [];
          const item = toVisibleProductResponse(row);
          if (item && row.type === 'avatar' && meta.rarity) item.metadata = { ...item.metadata, rarity: meta.rarity } as ProductMetadata;
          return item ? [item] : [];
        }
        const item = toVisibleProductResponse(row);
        return item ? [item] : [];
      }),
    };
  },

  async createCheckoutSession(
    userId: string,
    productSlug: string,
    options: {
      user?: { id: string; email?: string | null; is_guest?: boolean | null };
      quoteHash?: string;
      pricing?: PricingInput;
      choice?: string | null;
      locale?: CheckoutLocale;
      replaces?: readonly string[];
    } = {}
  ): Promise<{ url: string; quote?: unknown; quoteHash?: string; sessionId?: string }> {
    if (!stripe || !checkoutConfigured() || !config.STRIPE_SUCCESS_URL || !config.STRIPE_CANCEL_URL) {
      throw new ExternalServiceError('Stripe is not configured');
    }

    const product = await storeRepo.getProductBySlug(productSlug);
    if (!product || !product.is_active) {
      throw new NotFoundError('Store product not found');
    }
    if (product.type === 'ticket_pack') throw ticketPackUnavailable(product);
    if (isQuotedRealMoneyRow(product)) {
      return realMoneyService.createCheckout(options.user ?? { id: userId }, productSlug, options.quoteHash, {
        ...(options.pricing ?? { country: null }),
        choice: options.choice ?? null,
        locale: options.locale,
        replaces: options.replaces,
      });
    }
    if (product.type === 'coin_pack' && isSeason3ItemsEnabled()) {
      throw new NotFoundError('Store product not found');
    }
    // The cash switch covers the legacy Stripe path too, with Season 3 items on or off.
    assertRealMoneyEnabled();
    if (product.type !== 'coin_pack') {
      throw new BadRequestError('Only coin packs are purchasable via Stripe checkout');
    }
    let purchase: StorePurchaseRow | null = null;

    try {
      await verifyStripeAccount(stripe);
      purchase = await storeRepo.createPurchase({
        userId,
        productId: product.id,
        amountCents: product.price_cents,
        currency: product.currency,
      });

      const name = parseI18nField(product.name).en ?? product.slug;
      const description = parseI18nField(product.description).en ?? undefined;

      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        line_items: [{
          price_data: {
            currency: product.currency,
            unit_amount: product.price_cents,
            product_data: {
              name,
              description,
            },
          },
          quantity: 1,
        }],
        metadata: {
          purchaseId: purchase.id,
          userId,
          productSlug: product.slug,
          productType: product.type,
        },
        branding_settings: {
          display_name: 'Quizball',
          background_color: '#131F24',
          button_color: '#58CC02',
          font_family: 'nunito',
          border_style: 'pill',
        },
        success_url: appendCheckoutSessionId(config.STRIPE_SUCCESS_URL),
        cancel_url: config.STRIPE_CANCEL_URL,
      });

      if (!session.url) {
        throw new ExternalServiceError('Stripe checkout session did not return a URL');
      }

      await storeRepo.updatePurchaseStripeCheckoutId(purchase.id, session.id);
      await storeRepo.insertTransactionLog({
        eventType: 'checkout_session_created',
        outcome: 'success',
        purchaseId: purchase.id,
        userId,
        productId: product.id,
        stripeCheckoutId: session.id,
        requestId: getRequestId(),
        metadata: {
          productSlug: product.slug,
          productType: product.type,
        } as unknown as Json,
      });

      return { url: session.url };
    } catch (error) {
      if (purchase) {
        await storeRepo.markPurchaseFailed(purchase.id);
      }

      await storeRepo.insertTransactionLog({
        eventType: 'checkout_session_failed',
        outcome: 'failure',
        purchaseId: purchase?.id ?? null,
        userId,
        productId: product.id,
        errorCode: getErrorCode(error),
        errorMessage: getErrorMessage(error),
        requestId: getRequestId(),
        metadata: {
          productSlug: product.slug,
          productType: product.type,
        } as unknown as Json,
      });

      logger.error({ err: error, userId, productSlug }, 'Failed to create Stripe checkout session');
      if (error instanceof AppError) {
        throw error;
      }
      throw new ExternalServiceError('Failed to create checkout session');
    }
  },

  async purchaseWithCoins(
    userId: string,
    productSlug: string,
    options: { requestId?: string; maxPrice?: number } = {}
  ): Promise<{ wallet: StoreWalletResponse; receipt?: StorePurchaseReceipt }> {
    let productForError: StoreProductRow | null = null;
    const requestId = options.requestId?.toLowerCase() ?? null;

    try {
      return await sql.begin(async (tx): Promise<{ wallet: StoreWalletResponse; receipt?: StorePurchaseReceipt }> => {
        const product = await storeRepo.getProductBySlugInTx(tx, productSlug, true);
        // Purchase intents are a game-item contract only: an older replica ignores requestId, so honouring it for the
        // legacy types would promise a no-double-charge that a mixed deploy can't keep. Legacy purchases ignore it.
        if (requestId && (!product || isGameItemProductType(product.type) || isStarPackRow(product))) {
          // Wallet row first: a concurrent retry of this intent (or any purchase by this user) waits here, then sees
          // the committed receipt. The receipt is replayed before any availability/price/ownership check.
          const locked = await storeRepo.getWalletForUpdateInTx(tx, userId);
          if (!locked) {
            throw new NotFoundError('User not found');
          }
          const prior = await storeRepo.findPurchaseReceiptInTx(tx, userId, requestId);
          if (prior) {
            if (prior.request_slug !== productSlug) {
              throw new AppError(
                'This purchase request id was already used for another item',
                409,
                ErrorCode.REQUEST_ID_REUSED,
                { requestId, productSlug }
              );
            }
            return { wallet: buildWalletResponse(locked), receipt: toReceipt(prior, true) };
          }
        }

        productForError = product;

        if (!product || !product.is_active || (RETIRED_PRODUCT_TYPES as readonly string[]).includes(product.type)) {
          throw new NotFoundError('Store product not found');
        }

        if (isGameItemProductType(product.type)) {
          if (!isSeason3ItemsEnabled()) {
            throw new NotFoundError('Store product not found');
          }
          if (!requestId) {
            throw new BadRequestError('requestId is required for this item');
          }
          return purchaseGameItemInTx(tx, userId, product as StoreProductRow & { type: GameItemProductType }, requestId, options.maxPrice);
        }

        if (isSeasonPassRow(product)) {
          return buySeasonPassInTx(tx, userId, product, options.maxPrice);
        }

        if (isStarPackRow(product) && starPackCoinPrice(product) !== null) {
          if (!isSeason3ItemsEnabled()) throw new NotFoundError('Store product not found');
          if (!requestId) throw new BadRequestError('requestId is required for this item');
          return buyStarPackInTx(tx, userId, product, requestId, options.maxPrice);
        }

        if (product.type === 'coin_pack' || product.type === 'chest') {
          throw new BadRequestError('Coin packs and chests must be purchased via Stripe checkout');
        }

        const coinsCost = product.price_cents;
        if (!Number.isInteger(coinsCost) || coinsCost <= 0) {
          throw new AppError('Invalid coin purchase price', 500, ErrorCode.INTERNAL_ERROR, {
            productId: product.id,
            slug: product.slug,
            priceCents: product.price_cents,
          });
        }

        let walletAfter: StoreWalletResponse;
        let inventoryDelta: Record<string, number> = {};

        switch (product.type) {
          case 'ticket_pack':
            throw ticketPackUnavailable(product);
          case 'avatar':
          case 'chance_card': {
            if (product.type === 'avatar' && isSeason3ItemsEnabled()) {
              // Earned frames and jerseys are never sold, even if one is switched on by mistake. (Season 3 only: with it
              // off, the legacy avatar purchase is exactly as before.)
              const item = itemMetaOf(product.metadata);
              if (item.acquire === 'earn' || item.buyVia !== null) {
                throw new NotFoundError('Store product not found');
              }
              // The wallet row first: a retried or doubled request waits here, then finds the item owned (one charge).
              if (!(await storeRepo.getWalletForUpdateInTx(tx, userId))) throw new NotFoundError('User not found');
              if ((await storeRepo.getInventoryQuantitiesInTx(tx, userId, [product.id])).has(product.id)) {
                throw new AppError('You already own this', 409, ErrorCode.ALREADY_OWNED, { slug: product.slug });
              }
              if (options.maxPrice !== undefined && coinsCost > options.maxPrice) {
                throw new AppError('The price changed', 409, ErrorCode.PRICE_CHANGED, { slug: product.slug, price: coinsCost, maxPrice: options.maxPrice });
              }
            }
            walletAfter = await applyWalletAdjustmentInTx(tx, userId, {
              coinsDelta: -coinsCost,
              insufficientCoinsMessage: 'Not enough coins for this purchase',
            });
            await storeRepo.upsertInventoryInTx(tx, userId, product.id, 1);
            inventoryDelta = { [product.slug]: 1 };
            break;
          }
          default:
            throw new BadRequestError('This product is no longer sold', {
              productId: product.id,
              productType: product.type,
            });
        }

        const purchase = await storeRepo.createCompletedPurchaseInTx(tx, {
          userId,
          productId: product.id,
          amountCents: coinsCost,
          currency: 'coins',
        });

        await storeRepo.insertTransactionLogInTx(tx, {
          eventType: 'fulfillment_succeeded',
          outcome: 'success',
          purchaseId: purchase.id,
          userId,
          productId: product.id,
          coinsDelta: -coinsCost,
          inventoryDelta,
          reason: 'coin_purchase',
          requestId: getRequestId(),
          metadata: {
            productSlug: product.slug,
            productType: product.type,
            currency: 'coins',
          } as unknown as Json,
        });

        return { wallet: walletAfter };
      });
    } catch (error) {
      const failureContext = buildCoinPurchaseFailureContext(productForError, productSlug);

      await storeRepo.insertTransactionLog({
        eventType: 'fulfillment_failed',
        outcome: 'failure',
        userId,
        productId: failureContext.productId,
        coinsDelta: failureContext.coinsDelta,
        reason: 'coin_purchase',
        errorCode: getErrorCode(error),
        errorMessage: getErrorMessage(error),
        requestId: getRequestId(),
        metadata: {
          productSlug: failureContext.productSlug,
          productType: failureContext.productType,
          currency: 'coins',
        } as unknown as Json,
      });

      throw error;
    }
  },

  async fulfillCheckout(
    stripeCheckoutId: string,
    paymentIntentId: string | null,
    stripeEvent?: { id: string; type: string; session: Stripe.Checkout.Session; captured?: CapturedPayment; received?: PaymentReceived | null }
  ): Promise<void> {
    let purchaseForFailure: StorePurchaseRow | null = null;
    let duplicatePurchaseId: string | null = null;
    let packsGrantedTo = null as string | null;

    try {
      await sql.begin(async (tx) => {
        if (stripeEvent && !(await realMoneyRepo.recordWebhookEventInTx(tx, stripeEvent.id, stripeEvent.type, stripeCheckoutId))) {
          return;
        }
        if (stripeEvent) await realMoneyService.attachSessionInTx(tx, stripeEvent.session);
        let completedPurchase = await storeRepo.markPurchaseCompletedInTx(
          tx,
          stripeCheckoutId,
          paymentIntentId
        );
        if (!completedPurchase && (stripeEvent?.session.payment_status === 'paid' || stripeEvent?.captured)) {
          completedPurchase = await realMoneyService.completeFailedPaidInTx(tx, stripeCheckoutId, paymentIntentId);
        }

        if (!completedPurchase) {
          const existingPurchase = await storeRepo.getPurchaseByStripeCheckoutIdInTx(
            tx,
            stripeCheckoutId
          );

          if (!existingPurchase) {
            throw new AppError(
              'Purchase not found for Stripe checkout id',
              500,
              ErrorCode.INTERNAL_ERROR,
              { stripeCheckoutId }
            );
          }

          if (existingPurchase.status === 'completed' || existingPurchase.status === 'refunded') {
            return;
          }

          throw new AppError(
            'Purchase is not in pending state',
            500,
            ErrorCode.INTERNAL_ERROR,
            { purchaseId: existingPurchase.id, status: existingPurchase.status }
          );
        }

        purchaseForFailure = completedPurchase;

        const product = await storeRepo.getProductByIdInTx(tx, completedPurchase.product_id);
        if (!product) {
          throw new AppError(
            'Purchase product not found',
            500,
            ErrorCode.INTERNAL_ERROR,
            { purchaseId: completedPurchase.id, productId: completedPurchase.product_id }
          );
        }

        const realMoneyPurchase = completedPurchase as RealMoneyPurchaseRow;
        if (realMoneyPurchase.grant_quote != null) {
          const result = await realMoneyService.grantInTx(tx, realMoneyPurchase, stripeEvent?.session ?? null, stripeEvent?.captured ?? stripeEvent?.received ?? null);
          if (result.duplicateOf || result.nothingLeft) duplicatePurchaseId = completedPurchase.id;
          if ((result.packs?.length ?? 0) > 0) packsGrantedTo = completedPurchase.user_id;
          await storeRepo.insertTransactionLogInTx(tx, {
            eventType: 'fulfillment_succeeded',
            outcome: 'success',
            purchaseId: completedPurchase.id,
            userId: completedPurchase.user_id,
            productId: completedPurchase.product_id,
            stripeCheckoutId,
            stripePaymentIntent: paymentIntentId,
            coinsDelta: result.totalCoins,
            inventoryDelta: Object.fromEntries(result.items.map((item) => [item.slug, item.quantity])),
            requestId: getRequestId(),
            metadata: { productSlug: product.slug, productType: product.type, eventId: stripeEvent?.id ?? null, result } as unknown as Json,
          });
          return;
        }

        let coinsDelta = 0;
        let inventoryDelta: Record<string, number> = {};
        let refundRequired = false;

        switch (product.type) {
          case 'coin_pack': {
            const parsed = coinPackMetadataSchema.safeParse(product.metadata);
            if (!parsed.success) {
              throw new AppError(
                'Invalid coin pack metadata',
                500,
                ErrorCode.INTERNAL_ERROR,
                { productId: product.id, slug: product.slug }
              );
            }
            const metadata = parsed.data;
            coinsDelta = metadata.coins;
            const wallet = await storeRepo.addCoinsInTx(tx, completedPurchase.user_id, coinsDelta);
            if (!wallet) {
              throw new AppError(
                'Failed to apply coin fulfillment',
                500,
                ErrorCode.INTERNAL_ERROR,
                { purchaseId: completedPurchase.id, userId: completedPurchase.user_id }
              );
            }
            break;
          }
          case 'avatar':
          case 'chance_card': {
            await storeRepo.upsertInventoryInTx(tx, completedPurchase.user_id, product.id, 1);
            inventoryDelta = { [product.slug]: 1 };
            break;
          }
          case 'ticket_pack':
            // Tickets were removed and no cash ticket pack is active. A paid one is completed with nothing granted
            // (a retried webhook can't help); its log row carries refundRequired so it can be found and refunded.
            refundRequired = true;
            logger.error(
              { purchaseId: completedPurchase.id, userId: completedPurchase.user_id, productSlug: product.slug, stripeCheckoutId },
              'Ticket pack paid after tickets were removed: nothing granted, refund it by hand'
            );
            break;
          default:
            throw new AppError(
              'Unsupported product type during fulfillment',
              500,
              ErrorCode.INTERNAL_ERROR,
              { purchaseId: completedPurchase.id, productType: product.type }
            );
        }

        await storeRepo.insertTransactionLogInTx(tx, {
          eventType: 'fulfillment_succeeded',
          outcome: 'success',
          purchaseId: completedPurchase.id,
          userId: completedPurchase.user_id,
          productId: completedPurchase.product_id,
          stripeCheckoutId: stripeCheckoutId,
          stripePaymentIntent: paymentIntentId,
          coinsDelta,
          inventoryDelta,
          requestId: getRequestId(),
          metadata: {
            productSlug: product.slug,
            productType: product.type,
            ...(refundRequired ? { refundRequired: true, refundReason: 'tickets_removed' } : {}),
          } as unknown as Json,
        });
      });
    } catch (error) {
      const purchase = purchaseForFailure ?? await storeRepo.getPurchaseByStripeCheckoutId(stripeCheckoutId);

      await storeRepo.insertTransactionLog({
        eventType: 'fulfillment_failed',
        outcome: 'failure',
        purchaseId: purchase?.id ?? null,
        userId: purchase?.user_id ?? null,
        productId: purchase?.product_id ?? null,
        stripeCheckoutId,
        stripePaymentIntent: paymentIntentId,
        errorCode: getErrorCode(error),
        errorMessage: getErrorMessage(error),
        requestId: getRequestId(),
      });

      logger.error({ err: error, stripeCheckoutId }, 'Store fulfillment failed');
      throw error;
    }
    if (packsGrantedTo) announceAuctionPacksChanged(packsGrantedTo);
    // A refund or dispute that came before this fulfilment is applied now (the reconciler retries a failure).
    const due = await realMoneyRepo.reversalDueForCheckout(stripeCheckoutId).catch(() => null);
    if (due?.stripe_payment_intent) {
      await realMoneyService.reconcileReversals({ id: `reversal_due_${due.id}_${Date.now()}`, type: 'reconcile.reversal_due' }, due.stripe_payment_intent).catch((error: unknown) =>
        logger.warn({ err: error, purchaseId: due.id }, 'Reversal that came before fulfilment not applied yet; the reconciler retries'));
    }
    // After the commit, never inside it: a failed refund is retried by the reconciler.
    if (duplicatePurchaseId) {
      await realMoneyService.refundOwed(duplicatePurchaseId).catch((error: unknown) =>
        logger.error({ err: error, purchaseId: duplicatePurchaseId }, 'Duplicate once-only charge not refunded yet; the reconciler retries'));
    }
  },

  async getWallet(userId: string): Promise<StoreWalletResponse> {
    const wallet = await storeRepo.getWallet(userId);
    if (!wallet) {
      throw new NotFoundError('User not found');
    }
    return buildWalletResponse(wallet);
  },

  async getInventory(userId: string): Promise<{ items: StoreInventoryItemResponse[] }> {
    const rows = await storeRepo.listInventoryWithProducts(userId);
    return {
      items: rows.flatMap((row) => {
        const metadata = visibleProductMetadata(
          row.product_type,
          row.product_metadata,
          { productId: row.product_id, slug: row.product_slug }
        );
        if (!metadata) return [];
        return [{
          inventoryId: row.inventory_id,
          productId: row.product_id,
          slug: row.product_slug,
          type: row.product_type,
          name: parseI18nField(row.product_name),
          description: parseI18nField(row.product_description),
          metadata,
          quantity: row.quantity,
          acquiredAt: row.acquired_at,
        }];
      }),
    };
  },

  /** What a game item costs this user now (a bundle: 25 % off the children not owned yet), without buying it. */
  async quoteGameItem(userId: string, productSlug: string): Promise<GameItemQuote> {
    if (!isSeason3ItemsEnabled()) {
      throw new NotFoundError('Store product not found');
    }
    return sql.begin(async (tx) => {
      const product = await storeRepo.getProductBySlugInTx(tx, productSlug);
      if (!product || !product.is_active || !isGameItemProductType(product.type)) {
        throw new NotFoundError('Store product not found');
      }
      const base = { slug: product.slug, type: product.type, listPrice: product.price_cents };
      try {
        const plan = await planGameItemPurchaseInTx(tx, userId, product as StoreProductRow & { type: GameItemProductType });
        return {
          ...base,
          price: plan.price,
          worth: plan.worth,
          owned: false,
          grants: plan.grants.map((grant) => ({ slug: grant.product.slug, quantity: grant.quantity })),
        };
      } catch (error) {
        if (error instanceof AppError && error.code === ErrorCode.ALREADY_OWNED) {
          return { ...base, price: 0, worth: 0, owned: true, grants: [] };
        }
        throw error;
      }
    });
  },

  async applyManualAdjustment(
    actorUserId: string,
    input: ManualAdjustmentInput
  ): Promise<ManualAdjustmentResult> {
    const coinsDelta = input.coinsDelta ?? 0;
    const inventoryGrants = input.inventoryGrants ?? [];

    if (input.idempotencyKey) {
      const existingLog = await storeRepo.findManualAdjustmentSuccessByIdempotencyKey(input.idempotencyKey);
      if (existingLog) {
        const parsed = manualAdjustmentLogMetadataSchema.safeParse(existingLog.metadata);
        if (parsed.success) {
          return {
            applied: false,
            wallet: walletFromAdjustmentSnapshot(parsed.data.walletAfter),
            inventoryApplied: parsed.data.inventoryApplied,
          };
        }

        const wallet = await this.getWallet(input.userId);
        return {
          applied: false,
          wallet,
          inventoryApplied: inventoryGrants,
        };
      }
    }

    try {
      const result = await sql.begin(async (tx) => {
        const walletAfter = await applyWalletAdjustmentInTx(tx, input.userId, {
          coinsDelta,
          insufficientCoinsMessage: 'Manual adjustment would result in negative balance',
        });

        const appliedInventory: Array<{ productSlug: string; quantity: number }> = [];
        const inventoryDelta: Record<string, number> = {};

        for (const grant of inventoryGrants) {
          const product = await storeRepo.getProductBySlugInTx(tx, grant.productSlug);
          if (!product || !product.is_active) {
            throw new NotFoundError(`Store product not found: ${grant.productSlug}`);
          }

          if (product.type !== 'avatar' && product.type !== 'chance_card') {
            throw new BadRequestError(
              `Inventory grants only support avatar/chance_card products: ${grant.productSlug}`
            );
          }

          await storeRepo.upsertInventoryInTx(tx, input.userId, product.id, grant.quantity);
          appliedInventory.push({
            productSlug: product.slug,
            quantity: grant.quantity,
          });
          inventoryDelta[product.slug] = (inventoryDelta[product.slug] ?? 0) + grant.quantity;
        }

        await storeRepo.insertTransactionLogInTx(tx, {
          eventType: 'manual_adjustment_succeeded',
          outcome: 'success',
          userId: input.userId,
          actorUserId,
          coinsDelta,
          inventoryDelta,
          reason: input.reason,
          requestId: getRequestId(),
          idempotencyKey: input.idempotencyKey ?? null,
          metadata: {
            // The full response, so a replica still running the previous parser can replay this receipt.
            walletAfter,
            inventoryApplied: appliedInventory,
          } as unknown as Json,
        });

        return {
          walletAfter,
          inventoryApplied: appliedInventory,
        };
      });

      if (input.notify) {
        await notifyWalletChange(input.userId, {
          coinsDelta,
          reason: input.reason,
        });
      }

      return {
        applied: true,
        wallet: result.walletAfter,
        inventoryApplied: result.inventoryApplied,
      };
    } catch (error) {
      if (input.idempotencyKey && isPgUniqueViolation(error)) {
        const existingLog = await storeRepo.findManualAdjustmentSuccessByIdempotencyKey(
          input.idempotencyKey
        );
        if (existingLog) {
          const parsed = manualAdjustmentLogMetadataSchema.safeParse(existingLog.metadata);
          if (parsed.success) {
            return {
              applied: false,
              wallet: walletFromAdjustmentSnapshot(parsed.data.walletAfter),
              inventoryApplied: parsed.data.inventoryApplied,
            };
          }
        }
      }

      await storeRepo.insertTransactionLog({
        eventType: 'manual_adjustment_failed',
        outcome: 'failure',
        userId: input.userId,
        actorUserId,
        coinsDelta,
        reason: input.reason,
        errorCode: getErrorCode(error),
        errorMessage: getErrorMessage(error),
        requestId: getRequestId(),
        idempotencyKey: input.idempotencyKey ?? null,
        metadata: {
          inventoryRequested: inventoryGrants,
        } as unknown as Json,
      });

      throw error;
    }
  },

  async listTransactions(query: ListStoreTransactionsQuery) {
    const result = await storeRepo.listTransactionLogs(query);
    return {
      items: result.items.map(toStoreTransactionLogResponse),
      page: query.page,
      limit: query.limit,
      total: result.total,
      totalPages: Math.ceil(result.total / query.limit),
    };
  },

  async applyDevSelfGrant(userId: string, input: DevGrantSelfBody): Promise<{ wallet: StoreWalletResponse }> {
    if (config.NODE_ENV !== 'local') {
      throw new NotFoundError('Not found');
    }

    const result = await this.applyManualAdjustment(userId, {
      userId,
      coinsDelta: input.coinsDelta,
      reason: 'dev_store_self_grant',
    });

    return { wallet: result.wallet };
  },

  async logWebhookReceived(payload: {
    stripeCheckoutId: string | null;
    eventId: string;
    eventType: string;
  }): Promise<void> {
    await storeRepo.insertTransactionLog({
      eventType: 'webhook_received',
      outcome: 'success',
      stripeCheckoutId: payload.stripeCheckoutId,
      reason: payload.eventType,
      requestId: getRequestId(),
      metadata: {
        eventId: payload.eventId,
        eventType: payload.eventType,
      } as unknown as Json,
    });
  },

  async logWebhookSignatureInvalid(details: { message: string }): Promise<void> {
    await storeRepo.insertTransactionLog({
      eventType: 'webhook_signature_invalid',
      outcome: 'failure',
      errorCode: ErrorCode.AUTHENTICATION_ERROR,
      errorMessage: details.message,
      requestId: getRequestId(),
    });
  },
};
