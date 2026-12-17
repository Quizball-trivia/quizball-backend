import { checkoutConfigured, verifyStripeAccount } from './stripe-mode.js';
import { chargeEntry, refundEntry, TicketShortage } from './ranked-entry.js';
import { membership } from './premium.js';
import { z } from 'zod';
import type Stripe from 'stripe';
import { sql, type TransactionSql } from '../../db/index.js';
import type { Json } from '../../db/types.js';
import { config } from '../../core/config.js';
import { AppError, BadRequestError, ErrorCode, ExternalServiceError, NotFoundError } from '../../core/errors.js';
import { russianPlural } from '../../core/i18n.js';
import { logger } from '../../core/logger.js';
import { getRequestId } from '../../core/request-context.js';
import { usersRepo } from '../users/users.repo.js';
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
  isAuctionPackRow, isQuotedRealMoneyRow, isSeason3CoinPackRow, isSeason3RealMoneyRow, isSeasonPassRow,
  season3CoinPackMetadataSchema,
} from './real-money.js';
import { announceAuctionPacksChanged } from '../auction/v2/auction2.pack-access.js';
import { realMoneyRepo, type RealMoneyPurchaseRow } from './real-money.repo.js';
import { itemMetaOf } from '../items/items.meta.js';
import type { CheckoutLocale } from './checkout-locales.js';
import { assertRealMoneyEnabled, isRealMoneyEnabled, realMoneyService, type CapturedPayment, type PaymentReceived, type PricingInput } from './real-money.service.js';
import {
  MAX_TICKETS,
  NO_TICKET_PURCHASES,
  resolveHydratedTicketState,
  ticketRefillService,
} from './ticket-refill.service.js';
import {
  avatarMetadataSchema,
  chanceCardMetadataSchema,
  coinPackMetadataSchema,
  type DevGrantSelfBody,
  i18nMapSchema,
  manualInventoryGrantSchema,
  storeWalletResponseSchema,
  ticketPackMetadataSchema,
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
  WalletStateRow,
} from './store.types.js';

const manualAdjustmentLogMetadataSchema = z.object({
  walletAfter: storeWalletResponseSchema.or(
    z.object({
      coins: z.number().int().nonnegative(),
      tickets: z.number().int().nonnegative(),
    }).transform((wallet) => ({
      ...wallet,
      ticketPurchaseCooldown: NO_TICKET_PURCHASES,
    }))
  ),
  inventoryApplied: z.array(manualInventoryGrantSchema),
});

// Kept for the admin reset of historical purchases (Georgia midnight).
function ticketPurchaseWindowSinceIso(now = new Date()): string {
  const offset = 4 * 60 * 60 * 1000;
  const day = 24 * 60 * 60 * 1000;
  return new Date(Math.floor((now.getTime() + offset) / day) * day - offset).toISOString();
}

/** Season 3 has no tickets: nothing is consumed, refunded or sold; leftover balances stay in the DB untouched. */
export function isTicketsOff(): boolean {
  return config.SEASON3_TICKETS_OFF;
}

function ticketPackUnavailable(product: Pick<StoreProductRow, 'slug'>): AppError {
  return new AppError('This item is not available right now', 409, ErrorCode.ITEM_UNAVAILABLE, { slug: product.slug });
}

export function buildWalletResponse(
  wallet: Pick<WalletRow, 'coins' | 'coin_fraction_minor' | 'coin_debt_minor' | 'tickets'>
): StoreWalletResponse {
  const response: StoreWalletResponse = {
    coins: wallet.coin_fraction_minor == null ? wallet.coins : coinPartsToDisplay(wallet.coins, wallet.coin_fraction_minor),
    tickets: Math.min(MAX_TICKETS, wallet.tickets),
    ticketPurchaseCooldown: NO_TICKET_PURCHASES,
  };
  // Season 3 only: with Items off the legacy wallet shape stays exactly as it was.
  if (isSeason3ItemsEnabled()) response.coinDebt = Number(wallet.coin_debt_minor ?? 0) / COIN_MINOR_SCALE;
  if (isTicketsOff()) response.ticketsEnabled = false;
  return response;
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
    case 'ticket_pack': {
      const parsed = ticketPackMetadataSchema.safeParse(rawMetadata);
      if (!parsed.success) {
        throw new AppError(
          'Invalid ticket pack metadata',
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
 * The metadata a reader may show for this product, or null to skip the row. The four legacy types stay strict (a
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

function toVisibleProductResponse(row: StoreProductRow): StoreProductResponse | null {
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

export async function lockedWalletResponseInTx(
  _tx: TransactionSql,
  _userId: string,
  wallet: WalletStateRow
): Promise<StoreWalletResponse> {
  const hydrated = resolveHydratedTicketState(wallet, new Date().toISOString());
  const premium = await membership(_userId, _tx);
  const response = buildWalletResponse(
    { coins: wallet.coins, coin_fraction_minor: wallet.coin_fraction_minor, coin_debt_minor: wallet.coin_debt_minor, tickets: hydrated.tickets }
  );
  return premium ? { ...response, premium } : response;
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
    coinsDelta: product.type === 'coin_pack' ? 0 : isSeasonPassRow(product) ? -config.SEASON_PASS_PRICE_COINS : -product.price_cents,
    productSlug: product.slug,
    productType: product.type,
  };
}

export async function applyWalletAdjustmentInTx(
  tx: TransactionSql,
  userId: string,
  adjustments: {
    coinsDelta: number;
    ticketsDelta: number;
    rejectTicketOverflow?: boolean;
    insufficientCoinsMessage?: string;
  }
): Promise<{ wallet: StoreWalletResponse; appliedTicketsDelta: number }> {
  const nowIso = new Date().toISOString();
  const wallet = await storeRepo.getWalletForUpdateInTx(tx, userId);
  if (!wallet) {
    throw new NotFoundError('User not found');
  }

  const hydrated = resolveHydratedTicketState(wallet, nowIso);
  const currentCoins = wallet.coins;
  const currentTickets = hydrated.tickets;
  const currentAnchor = hydrated.ticketsRefillStartedAt;
  const nextCoins = currentCoins + adjustments.coinsDelta;

  if (nextCoins < 0) {
    throw new BadRequestError(
      adjustments.insufficientCoinsMessage ?? 'Not enough coins for this purchase'
    );
  }

  let nextTickets = currentTickets;
  let nextAnchor = currentAnchor;
  let appliedTicketsDelta = 0;

  if (adjustments.ticketsDelta > 0) {
    const availableSpace = Math.max(0, MAX_TICKETS - currentTickets);
    if (availableSpace === 0 || (adjustments.rejectTicketOverflow && adjustments.ticketsDelta > availableSpace)) {
      throw new AppError(
        'Tickets are already full',
        400,
        ErrorCode.TICKETS_FULL,
        {
          userId,
          requestedAmount: adjustments.ticketsDelta,
          availableSpace,
          maxTickets: MAX_TICKETS,
        }
      );
    }
    appliedTicketsDelta = Math.min(adjustments.ticketsDelta, availableSpace);
    nextTickets = currentTickets + appliedTicketsDelta;
    nextAnchor = nextTickets >= MAX_TICKETS ? null : currentAnchor;
  } else if (adjustments.ticketsDelta < 0) {
    if (currentTickets + adjustments.ticketsDelta < 0) {
      throw new BadRequestError('Manual adjustment would result in negative ticket balance', {
        userId,
      });
    }
    appliedTicketsDelta = adjustments.ticketsDelta;
    nextTickets = currentTickets + adjustments.ticketsDelta;
    nextAnchor = nextTickets >= MAX_TICKETS ? null : currentAnchor ?? nowIso;
  }

  const updated = await storeRepo.setWalletStateInTx(tx, userId, {
    coins: nextCoins,
    tickets: nextTickets,
    ticketsRefillStartedAt: nextAnchor,
  });
  if (!updated) {
    throw new NotFoundError('User not found');
  }

  return {
    wallet: await lockedWalletResponseInTx(tx,userId,updated),
    appliedTicketsDelta,
  };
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
 * from planGameItemPurchaseInTx, so a pack grants all of its helplines or nothing and a bundle charges only the
 * children not owned yet. The intent id and slug are stored on the purchase row for replays.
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
  const { wallet } = await applyWalletAdjustmentInTx(tx, userId, {
    coinsDelta: -plan.price,
    ticketsDelta: 0,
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
 * Notify a user about coins/tickets they received via an admin adjustment.
 * Best-effort: the wallet change has already committed; a notification failure
 * must not surface to the caller.
 */
async function notifyWalletChange(
  userId: string,
  change: { coinsDelta: number; ticketsDelta: number; reason: string }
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
  if (change.ticketsDelta !== 0) {
    parts.push(`${change.ticketsDelta > 0 ? '+' : ''}${change.ticketsDelta} tickets`);
    partsKa.push(`${change.ticketsDelta > 0 ? '+' : ''}${change.ticketsDelta} ბილეთი`);
    partsRu.push(`${change.ticketsDelta > 0 ? '+' : ''}${change.ticketsDelta} ${russianPlural(change.ticketsDelta, 'билет', 'билета', 'билетов')}`);
    partsPt.push(`${change.ticketsDelta > 0 ? '+' : ''}${change.ticketsDelta} ${Math.abs(change.ticketsDelta) === 1 ? 'ingresso' : 'ingressos'}`);
    partsDe.push(`${change.ticketsDelta > 0 ? '+' : ''}${change.ticketsDelta} ${Math.abs(change.ticketsDelta) === 1 ? 'Ticket' : 'Tickets'}`);
    partsFr.push(`${change.ticketsDelta > 0 ? '+' : ''}${change.ticketsDelta} ${Math.abs(change.ticketsDelta) === 1 ? 'ticket' : 'tickets'}`);
    partsId.push(`${change.ticketsDelta > 0 ? '+' : ''}${change.ticketsDelta} tiket`);
    partsAr.push(`تذكرة: ${change.ticketsDelta > 0 ? '+' : ''}${change.ticketsDelta}`);
    partsIt.push(`${change.ticketsDelta > 0 ? '+' : ''}${change.ticketsDelta} ${Math.abs(change.ticketsDelta) === 1 ? 'biglietto' : 'biglietti'}`);
    partsEl.push(`${change.ticketsDelta > 0 ? '+' : ''}${change.ticketsDelta} ${Math.abs(change.ticketsDelta) === 1 ? 'εισιτήριο' : 'εισιτήρια'}`);
    partsEs.push(`${change.ticketsDelta > 0 ? '+' : ''}${change.ticketsDelta} ${Math.abs(change.ticketsDelta) === 1 ? 'ticket' : 'tickets'}`);
    partsTr.push(`${change.ticketsDelta > 0 ? '+' : ''}${change.ticketsDelta} bilet`);
  }
  if (parts.length === 0) return;

  try {
    await notificationsService.notify(userId, {
      type: 'points_adjustment',
      title: { en: 'Your wallet was updated', es: 'Tu saldo se actualizó', tr: 'Bakiyen güncellendi', ka: 'შენი საფულე განახლდა', ru: 'Твой кошелёк обновлён', pt: 'Sua carteira foi atualizada', de: 'Dein Guthaben wurde aktualisiert', id: "Dompetmu telah diperbarui", ar: "تم تحديث محفظتك", it: 'Il tuo saldo è stato aggiornato', fr: 'Ton solde a été mis à jour', el: 'Το πορτοφόλι σου ενημερώθηκε' },
      body: { en: `You received ${parts.join(' and ')}.`, es: `Recibiste ${partsEs.join(' y ')}.`, tr: `Aldıkların: ${partsTr.join(' ve ')}.`, ka: `მიიღე ${partsKa.join(' და ')}.`, ru: `Изменение баланса: ${partsRu.join(' и ')}.`, pt: `Você recebeu ${partsPt.join(' e ')}.`, de: `Du hast ${partsDe.join(' und ')} erhalten.`, id: `Kamu menerima ${partsId.join(' dan ')}.`, ar: `${partsAr.join('، ')}.`, it: `Hai ricevuto ${partsIt.join(' e ')}.`, fr: `Tu as reçu ${partsFr.join(' et ')}.`, el: `Έλαβες ${partsEl.join(' και ')}.` },
      data: { coinsDelta: change.coinsDelta, ticketsDelta: change.ticketsDelta, reason: change.reason },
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
  const result = await applyWalletAdjustmentInTx(tx, userId, { coinsDelta: -price, ticketsDelta: 0 });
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
    coinsDelta: -price, ticketsDelta: 0, inventoryDelta: Object.fromEntries(items.map(item => [item.slug, item.quantity])),
    reason: 'season_pass_coins', requestId: getRequestId(), metadata: { productSlug: product.slug, currency: 'coins' },
  });
  return { wallet: result.wallet };
}

export const storeService = {
  async listProducts(nativeCatalogue?: ReadonlySet<string>): Promise<{ items: StoreProductResponse[] }> {
    const rows = await storeRepo.listActiveProducts();
    return {
      items: rows.flatMap((row) => {
        // Season 3 cash products (its coin packs and chests) are listed only while the cash switch is on. Nothing else
        // is touched by the cash switch. Never advertise a coin-priced ticket pack.
        if (isSeasonPassRow(row) || (isSeason3RealMoneyRow(row) && (nativeCatalogue ? !nativeCatalogue.has(row.slug) : !isRealMoneyEnabled()))) return [];
        if (row.type === 'ticket_pack' && (isTicketsOff() || row.currency.toLowerCase() === 'coins')) return [];
        // Auction packs are sold from the Auction room and the Auction packs endpoints, never from this list.
        if (isAuctionPackRow(row)) return [];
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
    if (product.type === 'ticket_pack' && isTicketsOff()) throw ticketPackUnavailable(product);
    // With Season 3 on, the cash switch also covers the legacy Stripe path; with it off, that path is unchanged.
    if (isSeason3ItemsEnabled()) assertRealMoneyEnabled();
    if (product.type !== 'coin_pack' && product.type !== 'ticket_pack') {
      throw new BadRequestError('Only coin packs and ticket packs are purchasable via Stripe checkout');
    }

    if (product.type === 'ticket_pack') {
      if (product.currency.toLowerCase() === 'coins') throw ticketPackUnavailable(product);
      const parsed = ticketPackMetadataSchema.safeParse(product.metadata);
      if (!parsed.success) {
        throw new AppError(
          'Invalid ticket pack metadata',
          500,
          ErrorCode.INTERNAL_ERROR,
          { productId: product.id, slug: product.slug }
        );
      }

      const wallet = await storeRepo.getWallet(userId);
      if (!wallet) {
        throw new NotFoundError('User not found');
      }
      const hydratedWallet = resolveHydratedTicketState(wallet);
      const availableSpace = Math.max(0, MAX_TICKETS - hydratedWallet.tickets);
      if (availableSpace === 0 || parsed.data.tickets > availableSpace) {
        throw new AppError(
          'Tickets are already full',
          400,
          ErrorCode.TICKETS_FULL,
          {
            userId,
            requestedAmount: parsed.data.tickets,
            availableSpace,
            maxTickets: MAX_TICKETS,
            productSlug,
          }
        );
      }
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
        if (requestId && (!product || isGameItemProductType(product.type))) {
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
            return { wallet: await lockedWalletResponseInTx(tx, userId, locked), receipt: toReceipt(prior, true) };
          }
        }

        productForError = product;

        if (!product || !product.is_active) {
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
        const ticketsDelta = 0;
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
            const updatedWallet = await applyWalletAdjustmentInTx(tx, userId, {
              coinsDelta: -coinsCost,
              ticketsDelta: 0,
              insufficientCoinsMessage: 'Not enough coins for this purchase',
            });
            walletAfter = updatedWallet.wallet;
            await storeRepo.upsertInventoryInTx(tx, userId, product.id, 1);
            inventoryDelta = { [product.slug]: 1 };
            break;
          }
          default:
            throw new AppError(
              'Unsupported product type for coin purchase',
              500,
              ErrorCode.INTERNAL_ERROR,
              { productId: product.id, productType: product.type }
            );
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
          ticketsDelta,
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
        let ticketsDelta = 0;
        let inventoryDelta: Record<string, number> = {};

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
          case 'ticket_pack': {
            const parsed = ticketPackMetadataSchema.safeParse(product.metadata);
            if (!parsed.success) {
              throw new AppError(
                'Invalid ticket pack metadata',
                500,
                ErrorCode.INTERNAL_ERROR,
                { productId: product.id, slug: product.slug }
              );
            }
            const metadata = parsed.data;
            const ticketGrant = await ticketRefillService.clampTicketGrantInTx(
              tx,
              completedPurchase.user_id,
              metadata.tickets,
              { rejectOnOverflow: true }
            );
            ticketsDelta = ticketGrant.grantedTickets;
            break;
          }
          case 'avatar':
          case 'chance_card': {
            await storeRepo.upsertInventoryInTx(tx, completedPurchase.user_id, product.id, 1);
            inventoryDelta = { [product.slug]: 1 };
            break;
          }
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
          ticketsDelta,
          inventoryDelta,
          requestId: getRequestId(),
          metadata: {
            productSlug: product.slug,
            productType: product.type,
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
    const premium = await membership(userId);
    const response = (wallet: StoreWalletResponse) => premium ? { ...wallet, premium } : wallet;
    if (isTicketsOff()) {
      // A plain read: the ticket hydration may write (clamp), and the purchase window is irrelevant without tickets.
      const wallet = await storeRepo.getWallet(userId);
      if (!wallet) throw new NotFoundError('User not found');
      return response(buildWalletResponse({ ...wallet, tickets: resolveHydratedTicketState(wallet).tickets }));
    }
    return response(buildWalletResponse(await ticketRefillService.hydrateTickets(userId)));
  },

  async consumeRankedTickets(
    userIds: string[], lobbyId?: string
  ): Promise<{ wallets: Record<string, StoreWalletResponse>; charged?: string[] } | null> {
    // Every ranked lobby records both debits and exemptions, even before Premium launches.
    // A later refund must use this receipt regardless of flag or credential changes.
    if (!isTicketsOff() && lobbyId) {
      try {
        const charged = await sql.begin(tx => chargeEntry(tx, 'kickoff', lobbyId, userIds));
        return { wallets: {}, charged };
      } catch (error) {
        if (error instanceof TicketShortage) return null;
        throw error;
      }
    }
    // Season 3: a ranked match needs no ticket; callers only log the wallets.
    if (isTicketsOff()) return { wallets: {} };
    const dedupedUserIds = [...new Set(userIds)].sort((left, right) => left.localeCompare(right));
    if (dedupedUserIds.length === 0) {
      return { wallets: {} };
    }

    return sql.begin(async (tx) => {
      const wallets: Record<string, StoreWalletResponse> = {};
      const hydratedWallets: Record<string, StoreWalletResponse> = {};

      for (const userId of dedupedUserIds) {
        const wallet = await ticketRefillService.hydrateTicketsInTx(tx, userId);
        if (!wallet) {
          throw new NotFoundError('User not found');
        }
        hydratedWallets[userId] = buildWalletResponse(wallet);
      }

      const insufficientUserIds = dedupedUserIds.filter((userId) => (hydratedWallets[userId]?.tickets ?? 0) < 1);
      if (insufficientUserIds.length > 0) {
        logger.info(
          {
            userIds: dedupedUserIds,
            insufficientUserIds,
            wallets: hydratedWallets,
          },
          'Ranked ticket consumption aborted before decrement: insufficient tickets'
        );
        return null;
      }

      for (const userId of dedupedUserIds) {
        const result = await ticketRefillService.consumeRankedTicketInTx(tx, userId);
        if (!result.wallet) {
          throw new NotFoundError('User not found');
        }
        if (!result.consumed) {
          throw new AppError(
            'Ranked ticket consumption failed after preflight',
            409,
            ErrorCode.CONFLICT,
            {
              userId,
              userIds: dedupedUserIds,
              preflightWallet: hydratedWallets[userId] ?? null,
            }
          );
        }
        wallets[userId] = buildWalletResponse(result.wallet);
      }

      logger.info(
        {
          userIds: dedupedUserIds,
          wallets,
        },
        'Ranked tickets consumed'
      );
      return { wallets };
    });
  },

  async refundRankedTickets(
    userIds: string[], receipt?: { matchId: string } | { lobbyId: string; restartDraft?: boolean }
  ): Promise<{ wallets: Record<string, StoreWalletResponse> }> {
    if (receipt) {
      const key = 'lobbyId' in receipt ? receipt.lobbyId :
        (await sql`SELECT lobby_id FROM matches WHERE id=${receipt.matchId}`)[0]?.lobby_id;
      if (key) {
        await sql.begin(async tx => {
          await refundEntry(tx, 'kickoff', key, userIds);
          // Only a draft restarted before a match exists can reuse this lobby's entry.
          if ('restartDraft' in receipt && receipt.restartDraft) {
            await tx.unsafe("DELETE FROM ranked_ticket_entries WHERE game='kickoff' AND entry_id=$1 AND refunded_at IS NOT NULL", [key]);
          }
        });
      }
      // A retry after a restarted draft may no longer have entries. Never mint a ticket.
      return { wallets: {} };
    }
    if (isTicketsOff()) return { wallets: {} };
    const dedupedUserIds = [...new Set(userIds)].sort((left, right) => left.localeCompare(right));
    if (dedupedUserIds.length === 0) {
      return { wallets: {} };
    }

    return sql.begin(async (tx) => {
      const wallets: Record<string, StoreWalletResponse> = {};

      for (const userId of dedupedUserIds) {
        const wallet = await ticketRefillService.hydrateTicketsForUpdateInTx(tx, userId);
        if (!wallet) {
          throw new NotFoundError('User not found');
        }

        const nextTickets = Math.min(MAX_TICKETS, wallet.tickets + 1);
        const nextAnchor = nextTickets >= MAX_TICKETS ? null : wallet.tickets_refill_started_at;
        const updated = await storeRepo.setTicketsStateInTx(tx, userId, nextTickets, nextAnchor);
        if (!updated) {
          throw new NotFoundError('User not found');
        }

        wallets[userId] = buildWalletResponse(updated);
      }

      logger.info(
        {
          userIds: dedupedUserIds,
          wallets,
        },
        'Ranked tickets refunded'
      );
      return { wallets };
    });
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
    const ticketsDelta = input.ticketsDelta ?? 0;
    const inventoryGrants = input.inventoryGrants ?? [];

    if (input.idempotencyKey) {
      const existingLog = await storeRepo.findManualAdjustmentSuccessByIdempotencyKey(input.idempotencyKey);
      if (existingLog) {
        const parsed = manualAdjustmentLogMetadataSchema.safeParse(existingLog.metadata);
        if (parsed.success) {
          return {
            applied: false,
            wallet: parsed.data.walletAfter,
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
        const adjustedWallet = await applyWalletAdjustmentInTx(tx, input.userId, {
          coinsDelta,
          ticketsDelta,
          rejectTicketOverflow: false,
          insufficientCoinsMessage: 'Manual adjustment would result in negative balance',
        });
        const walletAfter = adjustedWallet.wallet;
        const appliedTicketsDelta = adjustedWallet.appliedTicketsDelta;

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
          ticketsDelta: appliedTicketsDelta,
          inventoryDelta,
          reason: input.reason,
          requestId: getRequestId(),
          idempotencyKey: input.idempotencyKey ?? null,
          metadata: {
            walletAfter,
            inventoryApplied: appliedInventory,
          } as unknown as Json,
        });

        return {
          walletAfter,
          inventoryApplied: appliedInventory,
          appliedTicketsDelta,
        };
      });

      if (input.notify) {
        // Notify with the delta that was actually committed (a ticket grant may
        // be clamped by MAX_TICKETS), not the requested amount.
        await notifyWalletChange(input.userId, {
          coinsDelta,
          ticketsDelta: result.appliedTicketsDelta,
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
              wallet: parsed.data.walletAfter,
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
        ticketsDelta,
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

  /**
   * Admin: clear a user's rolling-window ticket-pack purchases (mark them
   * refunded) so the per-24h purchase cap no longer blocks them — i.e. let a
   * capped user buy again immediately. Audited in store_transaction_logs.
   */
  async resetTicketPurchaseWindow(
    actorUserId: string,
    userId: string,
    reason: string
  ): Promise<{ voided: number; wallet: StoreWalletResponse }> {
    const user = await usersRepo.getById(userId);
    if (!user) {
      throw new NotFoundError('User not found');
    }

    const sinceIso = ticketPurchaseWindowSinceIso();

    const voided = await sql.begin(async (tx) => {
      const count = await storeRepo.refundRecentTicketPurchasesInTx(tx, userId, sinceIso);
      await storeRepo.insertTransactionLogInTx(tx, {
        eventType: 'admin_ticket_window_reset',
        outcome: 'success',
        userId,
        actorUserId,
        reason,
        requestId: getRequestId(),
        metadata: { voidedPurchases: count, sinceIso } as unknown as Json,
      });
      return count;
    });

    // The refund + audit already committed. Fetching the refreshed wallet runs
    // ticket-refill hydration, which has its own optimistic-concurrency retry
    // and can still raise CONFLICT under contention. Don't fail the (already
    // applied) reset over a display read — fall back to a plain wallet read.
    let wallet: StoreWalletResponse;
    try {
      wallet = await this.getWallet(userId);
    } catch (err) {
      logger.warn({ err, userId }, 'Ticket-window reset: wallet hydrate failed, using plain read');
      const plainWallet = await storeRepo.getWallet(userId);
      if (!plainWallet) throw new NotFoundError('User not found');
      wallet = buildWalletResponse(plainWallet);
    }
    logger.info({ userId, actorUserId, voided }, 'Admin ticket purchase window reset');
    return { voided, wallet };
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
      ticketsDelta: input.ticketsDelta,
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
