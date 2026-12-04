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
import { coinPartsToDisplay } from './coin-amount.js';
import {
  isGameItemProductType,
  isLegacyProductType,
  isSeason3ItemsEnabled,
  parseGameItemMetadata,
  planGameItemPurchaseInTx,
} from './game-items.js';
import type { PurchaseReceiptRow } from './store.repo.js';
import { chestMetadataSchema, isSeason3CoinPackRow, isSeason3RealMoneyRow, isSeasonPassRow, season3CoinPackMetadataSchema } from './real-money.js';
import { realMoneyRepo, type RealMoneyPurchaseRow } from './real-money.repo.js';
import { itemMetaOf } from '../items/items.meta.js';
import { CRATES, CRATE_BLOCKED_COUNTRIES, CRATE_BY_ID, CRATE_RARITIES, crateAvailable, crateContents, drawPrize, itemChance, loadCrateProducts, toCrateProduct, type CrateDef, type CrateProduct, type CratePool, type CrateRarity } from './crates.js';
import type { CheckoutLocale } from './checkout-locales.js';
import { assertRealMoneyEnabled, isRealMoneyEnabled, realMoneyService, type CapturedPayment, type PaymentReceived, type PricingInput } from './real-money.service.js';
import {
  MAX_TICKETS,
  TICKET_PURCHASE_MAX_TICKETS_PER_WINDOW,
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
      ticketPurchaseCooldown: {
        canBuy: true,
        nextAvailableAt: null,
        remainingSeconds: 0,
        ticketsRemainingInWindow: TICKET_PURCHASE_MAX_TICKETS_PER_WINDOW,
      },
    }))
  ),
  inventoryApplied: z.array(manualInventoryGrantSchema),
});

// Players can buy up to TICKET_PURCHASE_MAX_TICKETS_PER_WINDOW *tickets* per
// FIXED daily window (quantity-based: the 5-pack uses the whole daily allowance,
// a 1-pack plus a 3-pack leaves room for one more single). The whole allowance
// RESETS TOGETHER at the start of each day, so the full-allowance 5-pack is
// always buyable right after a reset.
//
// The window resets at 00:00 Georgia time (Asia/Tbilisi = fixed UTC+4, no DST —
// see supabase/migrations/20260620000000_global_ticket_refill_cron.sql), i.e.
// 20:00 UTC. This mirrors the global ticket-refill cron's fixed Georgia grid.
//
// Previously this was a ROLLING 24h window keyed off each purchase's timestamp,
// which meant capacity trickled back in fragments (a 3+1+1 day never freed a
// contiguous block of 5) so the 5-pack was effectively never buyable — forcing
// players into pricier 3+1+1 (8,000 coins) instead of the 5-pack (5,000 coins).
const GEORGIA_UTC_OFFSET_MS = 4 * 60 * 60 * 1000; // Asia/Tbilisi, fixed UTC+4
const DAY_MS = 24 * 60 * 60 * 1000;

// Start of the current fixed daily window (most recent 00:00 Georgia time) and
// the next reset instant, computed arithmetically (safe because Tbilisi has no DST).
function getTicketPurchaseWindowBounds(now = new Date()): {
  windowStartMs: number;
  nextResetMs: number;
} {
  const nowMs = now.getTime();
  const windowStartMs = Math.floor((nowMs + GEORGIA_UTC_OFFSET_MS) / DAY_MS) * DAY_MS - GEORGIA_UTC_OFFSET_MS;
  return { windowStartMs, nextResetMs: windowStartMs + DAY_MS };
}

/** ISO timestamp of the current fixed daily window start (the `since` boundary). */
function ticketPurchaseWindowSinceIso(now = new Date()): string {
  return new Date(getTicketPurchaseWindowBounds(now).windowStartMs).toISOString();
}

type TicketPurchaseCooldown = StoreWalletResponse['ticketPurchaseCooldown'];

function buildTicketPurchaseCooldown(
  windowTicketCount: number,
  now = new Date()
): TicketPurchaseCooldown {
  const ticketsRemainingInWindow = Math.max(
    0,
    TICKET_PURCHASE_MAX_TICKETS_PER_WINDOW - Math.max(0, windowTicketCount)
  );

  // Under the per-window ticket cap → at least a single ticket is buyable now.
  if (ticketsRemainingInWindow > 0) {
    return { canBuy: true, nextAvailableAt: null, remainingSeconds: 0, ticketsRemainingInWindow };
  }

  // At the cap: the whole allowance frees at the next fixed daily reset.
  const { nextResetMs } = getTicketPurchaseWindowBounds(now);
  const remainingMs = nextResetMs - now.getTime();
  if (remainingMs <= 0) {
    return { canBuy: true, nextAvailableAt: null, remainingSeconds: 0, ticketsRemainingInWindow };
  }

  return {
    canBuy: false,
    nextAvailableAt: new Date(nextResetMs).toISOString(),
    remainingSeconds: Math.ceil(remainingMs / 1000),
    ticketsRemainingInWindow,
  };
}

export function buildWalletResponse(
  wallet: Pick<WalletRow, 'coins' | 'coin_fraction_minor' | 'tickets'>,
  ticketPurchaseCooldown: TicketPurchaseCooldown
): StoreWalletResponse {
  return {
    coins: wallet.coin_fraction_minor == null ? wallet.coins : coinPartsToDisplay(wallet.coins, wallet.coin_fraction_minor),
    tickets: wallet.tickets,
    ticketPurchaseCooldown,
  };
}

// Loads the real ticket-purchase cooldown for a user so wallet responses never
// default to "purchasable" regardless of purchase history. Enforces the fixed
// daily ticket-quantity cap (up to TICKET_PURCHASE_MAX_TICKETS_PER_WINDOW tickets
// per Georgia-time day).
async function loadTicketPurchaseCooldownInTx(
  tx: TransactionSql,
  userId: string
): Promise<TicketPurchaseCooldown> {
  // Capture one instant so the query boundary and the cooldown calc agree even
  // if the read straddles the daily reset boundary.
  const now = new Date();
  const sinceIso = ticketPurchaseWindowSinceIso(now);
  const window = await storeRepo.getTicketPackPurchaseWindowInTx(tx, userId, sinceIso);
  return buildTicketPurchaseCooldown(window.ticketCount, now);
}

function assertCanBuyTicketPack(
  cooldown: TicketPurchaseCooldown,
  userId: string,
  packTickets: number
): void {
  if (cooldown.canBuy && packTickets <= cooldown.ticketsRemainingInWindow) return;
  throw new AppError(
    `Ticket purchase limit reached (up to ${TICKET_PURCHASE_MAX_TICKETS_PER_WINDOW} tickets per 24 hours)`,
    400,
    ErrorCode.TICKET_PURCHASE_COOLDOWN,
    {
      userId,
      requestedTickets: packTickets,
      ticketsRemainingInWindow: cooldown.ticketsRemainingInWindow,
      nextAvailableAt: cooldown.nextAvailableAt,
      remainingSeconds: cooldown.remainingSeconds,
    }
  );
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

async function lockedWalletResponseInTx(
  tx: TransactionSql,
  userId: string,
  wallet: WalletStateRow
): Promise<StoreWalletResponse> {
  const hydrated = resolveHydratedTicketState(wallet, new Date().toISOString());
  return buildWalletResponse(
    { coins: wallet.coins, coin_fraction_minor: wallet.coin_fraction_minor, tickets: hydrated.tickets },
    await loadTicketPurchaseCooldownInTx(tx, userId)
  );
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
    coinsDelta: product.type === 'coin_pack' ? 0 : -product.price_cents,
    productSlug: product.slug,
    productType: product.type,
  };
}

async function applyWalletAdjustmentInTx(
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
    wallet: buildWalletResponse(updated, await loadTicketPurchaseCooldownInTx(tx, userId)),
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
    partsEl.push(`${change.ticketsDelta > 0 ? '+' : ''}${change.ticketsDelta} ${Math.abs(change.ticketsDelta) === 1 ? 'εισιτήριο' : 'εισιτήρια'}`);
    partsEs.push(`${change.ticketsDelta > 0 ? '+' : ''}${change.ticketsDelta} ${Math.abs(change.ticketsDelta) === 1 ? 'ticket' : 'tickets'}`);
    partsTr.push(`${change.ticketsDelta > 0 ? '+' : ''}${change.ticketsDelta} bilet`);
  }
  if (parts.length === 0) return;

  try {
    await notificationsService.notify(userId, {
      type: 'points_adjustment',
      title: { en: 'Your wallet was updated', es: 'Tu saldo se actualizó', tr: 'Bakiyen güncellendi', ka: 'შენი საფულე განახლდა', ru: 'Твой кошелёк обновлён', pt: 'Sua carteira foi atualizada', de: 'Dein Guthaben wurde aktualisiert', fr: 'Ton solde a été mis à jour', el: 'Το πορτοφόλι σου ενημερώθηκε' },
      body: { en: `You received ${parts.join(' and ')}.`, es: `Recibiste ${partsEs.join(' y ')}.`, tr: `Aldıkların: ${partsTr.join(' ve ')}.`, ka: `მიიღე ${partsKa.join(' და ')}.`, ru: `Изменение баланса: ${partsRu.join(' и ')}.`, pt: `Você recebeu ${partsPt.join(' e ')}.`, de: `Du hast ${partsDe.join(' und ')} erhalten.`, fr: `Tu as reçu ${partsFr.join(' et ')}.`, el: `Έλαβες ${partsEl.join(' και ')}.` },
      data: { coinsDelta: change.coinsDelta, ticketsDelta: change.ticketsDelta, reason: change.reason },
    });
  } catch (err) {
    logger.warn({ err, userId }, 'Failed to send wallet-change notification');
  }
}

// ---- Store crates (owner 12-04; Season 3 + SEASON3_CRATES_ENABLED) ----

export interface CrateItemView {
  key: string;
  kind: 'item';
  slot: CrateProduct['slot'];
  part: string;
  itemId: string;
  name: Record<string, string>;
  rarity: CrateRarity;
  earnedOnly: false;
  acquire: 'buy';
  owned: boolean;
  /** Percent. */
  chance: number;
}

export interface CrateView {
  id: string;
  version: number;
  name: Record<string, string>;
  price: number;
  odds: Record<CrateRarity, number>;
  duplicateCoins: number;
  /** Every promised rarity has items; otherwise it can't be opened. */
  available: boolean;
  /** Percent chance this member gets something they already own. */
  duplicateChance: number;
  /** The named items (common to epic). */
  items: CrateItemView[];
  /** The legendary tier, kept secret like a CS2 case's rare special item: only its odds and how many there are. */
  special: { chance: number; count: number } | null;
}

export interface CrateOpenReceipt {
  requestId: string;
  crateId: string;
  version: number;
  prize: CrateItemView;
  duplicate: boolean;
  coinsSpent: number;
  coinsBack: number;
  replayed: boolean;
}

const cratesOn = (): boolean => isSeason3ItemsEnabled() && config.SEASON3_CRATES_ENABLED;

function crateItem(p: CrateProduct, owned: boolean, chance: number): CrateItemView {
  return { key: `p:${p.slug}`, kind: 'item', slot: p.slot, part: p.part, itemId: p.itemId, name: p.name ?? {}, rarity: p.rarity, earnedOnly: false, acquire: 'buy', owned, chance };
}

function crateView(crate: CrateDef, contents: CratePool | null, owned: ReadonlySet<string>): CrateView {
  const items: CrateItemView[] = [];
  let duplicateChance = 0;
  const available = crateAvailable(crate, contents);
  const pool: CratePool = contents ?? { common: [], rare: [], epic: [], legendary: [] };
  for (const r of [...CRATE_RARITIES].reverse()) {
    if (crate.odds[r] <= 0) continue;
    const chance = itemChance(crate, pool, r);
    for (const p of pool[r]) {
      const own = owned.has(p.id);
      if (own) duplicateChance += chance;
      if (r !== 'legendary') items.push(crateItem(p, own, chance));
    }
  }
  const special = available && crate.odds.legendary > 0 ? { chance: crate.odds.legendary, count: pool.legendary.length } : null;
  return { id: crate.id, version: crate.version, name: crate.name, price: crate.price, odds: crate.odds, duplicateCoins: crate.duplicateCoins, available, duplicateChance: available ? duplicateChance : 0, items: available ? items : [], special };
}

async function crateBlockedFor(q: typeof sql, userId: string): Promise<boolean> {
  const [row] = await q<Array<{ country: string | null }>>`SELECT country FROM users WHERE id = ${userId}`;
  return !!row?.country && CRATE_BLOCKED_COUNTRIES.has(row.country.toUpperCase());
}

export const storeService = {
  /** The crates, what each can give and its odds, for this member (owned items marked). */
  async listCrates(userId: string): Promise<{ blocked: boolean; crates: CrateView[] }> {
    if (!cratesOn()) throw new AppError('Crates are off', 404, ErrorCode.FEATURE_DISABLED);
    const [products, ownedRows, blocked] = await Promise.all([
      loadCrateProducts(),
      sql<Array<{ product_id: string }>>`SELECT product_id FROM user_inventory WHERE user_id = ${userId}`,
      crateBlockedFor(sql, userId),
    ]);
    const owned = new Set(ownedRows.map((r) => r.product_id));
    return { blocked, crates: CRATES.map((c) => crateView(c, crateContents(c, products), owned)) };
  },

  /**
   * Open one crate: in one transaction, lock the wallet, replay a known request id, check the version and country,
   * debit, draw (crypto RNG, server side), grant the item or pay duplicate coins back, write the receipt.
   */
  async openCrate(userId: string, crateId: string, input: { requestId: string; version: number }): Promise<{ wallet: StoreWalletResponse; receipt: CrateOpenReceipt }> {
    if (!cratesOn()) throw new AppError('Crates are off', 404, ErrorCode.FEATURE_DISABLED);
    const requestId = input.requestId.toLowerCase();
    return sql.begin(async (tx) => {
      const q = tx as unknown as typeof sql;
      const locked = await storeRepo.getWalletForUpdateInTx(tx, userId);
      if (!locked) throw new NotFoundError('User not found');

      const [prior] = await q<Array<{ crate_id: string; crate_version: number; prize_product_id: string; duplicate: boolean; coins_spent: number; coins_back: number }>>`
        SELECT crate_id, crate_version, prize_product_id, duplicate, coins_spent, coins_back FROM store_crate_opens
        WHERE user_id = ${userId} AND request_id = ${requestId}`;
      if (prior) {
        if (prior.crate_id !== crateId) throw new AppError('This request id was already used for another crate', 409, ErrorCode.REQUEST_ID_REUSED, { requestId });
        const [row] = await q<Array<{ id: string; slug: string; type: string; name: Record<string, string> | null; metadata: Record<string, unknown>; is_active: boolean; price_cents: number }>>`
          SELECT id, slug, type, name, metadata, true AS is_active, price_cents FROM store_products WHERE id = ${prior.prize_product_id}`;
        const prize = row ? toCrateProduct(row) : null;
        if (!prize) throw new AppError('Crate prize is no longer readable', 500, ErrorCode.INTERNAL_ERROR, { requestId });
        return {
          wallet: await lockedWalletResponseInTx(tx, userId, locked),
          receipt: { requestId, crateId, version: prior.crate_version, prize: crateItem(prize, true, 0), duplicate: prior.duplicate, coinsSpent: prior.coins_spent, coinsBack: prior.coins_back, replayed: true },
        };
      }

      const crate = CRATE_BY_ID.get(crateId);
      if (!crate) throw new NotFoundError('Crate not found');
      if (input.version !== crate.version) throw new AppError('This crate changed; check its odds again', 409, ErrorCode.PRICE_CHANGED, { crateId, version: crate.version });
      if (await crateBlockedFor(q, userId)) throw new AppError('Crates are not available in your country', 403, ErrorCode.ITEM_UNAVAILABLE, { crateId });

      const pool = crateContents(crate, await loadCrateProducts(q));
      if (!crateAvailable(crate, pool)) throw new AppError('This crate is not available right now', 409, ErrorCode.ITEM_UNAVAILABLE, { crateId });

      await applyWalletAdjustmentInTx(tx, userId, { coinsDelta: -crate.price, ticketsDelta: 0, insufficientCoinsMessage: 'Not enough coins for this crate' });
      const { prize, roll } = drawPrize(crate, pool);
      const duplicate = (await storeRepo.getInventoryQuantitiesInTx(tx, userId, [prize.id])).has(prize.id);
      let wallet: StoreWalletResponse;
      if (duplicate) {
        wallet = (await applyWalletAdjustmentInTx(tx, userId, { coinsDelta: crate.duplicateCoins, ticketsDelta: 0 })).wallet;
      } else {
        await storeRepo.upsertInventoryInTx(tx, userId, prize.id, 1);
        wallet = await lockedWalletResponseInTx(tx, userId, (await storeRepo.getWalletForUpdateInTx(tx, userId))!);
      }
      const coinsBack = duplicate ? crate.duplicateCoins : 0;
      await q`
        INSERT INTO store_crate_opens (user_id, request_id, crate_id, crate_version, prize_product_id, prize_rarity, roll, duplicate, coins_spent, coins_back)
        VALUES (${userId}, ${requestId}, ${crate.id}, ${crate.version}, ${prize.id}, ${prize.rarity}, ${roll}, ${duplicate}, ${crate.price}, ${coinsBack})`;
      await storeRepo.insertTransactionLogInTx(tx, {
        eventType: 'fulfillment_succeeded',
        outcome: 'success',
        userId,
        productId: prize.id,
        coinsDelta: -crate.price + coinsBack,
        inventoryDelta: duplicate ? {} : { [prize.slug]: 1 },
        reason: 'crate_open',
        requestId: getRequestId(),
        metadata: { crateId: crate.id, crateVersion: crate.version, purchaseRequestId: requestId, rarity: prize.rarity, roll, duplicate, coinsSpent: crate.price, coinsBack } as unknown as Json,
      });
      return { wallet, receipt: { requestId, crateId: crate.id, version: crate.version, prize: crateItem(prize, true, 0), duplicate, coinsSpent: crate.price, coinsBack, replayed: false } };
    });
  },

  async listProducts(): Promise<{ items: StoreProductResponse[] }> {
    const rows = await storeRepo.listActiveProducts();
    return {
      items: rows.flatMap((row) => {
        // Season 3 cash products (its coin packs and chests) are listed only while the cash switch is on. Nothing else
        // is touched by it: ticket packs are priced in coins, and with Season 3 off the legacy store is exactly as before.
        if (isSeason3RealMoneyRow(row) && !isRealMoneyEnabled()) return [];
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
        // The Season Pass's price lives in config (a placeholder until the owner sets one), not in its row.
        if (item && isSeasonPassRow(row)) {
          item.priceCents = config.SEASON_PASS_PRICE_CENTS;
          item.metadata = { ...item.metadata, reducedPriceCents: config.SEASON_PASS_REDUCED_PRICE_CENTS } as unknown as ProductMetadata;
        }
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
    } = {}
  ): Promise<{ url: string; quote?: unknown; quoteHash?: string }> {
    if (!stripe || !config.STRIPE_SUCCESS_URL || !config.STRIPE_CANCEL_URL) {
      throw new ExternalServiceError('Stripe is not configured');
    }

    const product = await storeRepo.getProductBySlug(productSlug);
    if (!product || !product.is_active) {
      throw new NotFoundError('Store product not found');
    }
    if (realMoneyService.isSeason3RealMoneyRow(product)) {
      return realMoneyService.createCheckout(options.user ?? { id: userId }, productSlug, options.quoteHash, {
        ...(options.pricing ?? { country: null }),
        choice: options.choice ?? null,
        locale: options.locale,
      });
    }
    if (product.type === 'coin_pack' && isSeason3ItemsEnabled()) {
      throw new NotFoundError('Store product not found');
    }
    // With Season 3 on, the cash switch also covers the legacy Stripe path; with it off, that path is unchanged.
    if (isSeason3ItemsEnabled()) assertRealMoneyEnabled();
    if (product.type !== 'coin_pack' && product.type !== 'ticket_pack') {
      throw new BadRequestError('Only coin packs and ticket packs are purchasable via Stripe checkout');
    }

    if (product.type === 'ticket_pack') {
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
        let ticketsDelta = 0;
        let inventoryDelta: Record<string, number> = {};

        switch (product.type) {
          case 'ticket_pack': {
            const walletForLock = await storeRepo.getWalletForUpdateInTx(tx, userId);
            if (!walletForLock) {
              throw new NotFoundError('User not found');
            }

            const parsed = ticketPackMetadataSchema.safeParse(product.metadata);
            if (!parsed.success) {
              throw new AppError(
                'Invalid ticket pack metadata',
                500,
                ErrorCode.INTERNAL_ERROR,
                { productId: product.id, slug: product.slug }
              );
            }

            assertCanBuyTicketPack(
              await loadTicketPurchaseCooldownInTx(tx, userId),
              userId,
              parsed.data.tickets
            );

            const updatedWallet = await applyWalletAdjustmentInTx(tx, userId, {
              coinsDelta: -coinsCost,
              ticketsDelta: parsed.data.tickets,
              rejectTicketOverflow: true,
              insufficientCoinsMessage: 'Not enough coins for this purchase',
            });
            walletAfter = buildWalletResponse(
              updatedWallet.wallet,
              await loadTicketPurchaseCooldownInTx(tx, userId)
            );
            ticketsDelta = updatedWallet.appliedTicketsDelta;
            break;
          }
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
    // After the commit, never inside it: a failed refund is retried by the reconciler.
    if (duplicatePurchaseId) {
      await realMoneyService.refundOwed(duplicatePurchaseId).catch((error: unknown) =>
        logger.error({ err: error, purchaseId: duplicatePurchaseId }, 'Duplicate once-only charge not refunded yet; the reconciler retries'));
    }
  },

  async getWallet(userId: string): Promise<StoreWalletResponse> {
    const now = new Date();
    const sinceIso = ticketPurchaseWindowSinceIso(now);
    const [wallet, purchaseWindow] = await Promise.all([
      ticketRefillService.hydrateTickets(userId),
      storeRepo.getTicketPackPurchaseWindow(userId, sinceIso),
    ]);
    const cooldown = buildTicketPurchaseCooldown(purchaseWindow.ticketCount, now);
    return buildWalletResponse(wallet, cooldown);
  },

  async consumeRankedTickets(
    userIds: string[]
  ): Promise<{ wallets: Record<string, StoreWalletResponse> } | null> {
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
        hydratedWallets[userId] = buildWalletResponse(wallet, await loadTicketPurchaseCooldownInTx(tx, userId));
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
        wallets[userId] = buildWalletResponse(result.wallet, await loadTicketPurchaseCooldownInTx(tx, userId));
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
    userIds: string[]
  ): Promise<{ wallets: Record<string, StoreWalletResponse> }> {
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

        wallets[userId] = buildWalletResponse(updated, await loadTicketPurchaseCooldownInTx(tx, userId));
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
      const cooldownNow = new Date();
      const sinceIsoForCooldown = ticketPurchaseWindowSinceIso(cooldownNow);
      const [plainWallet, purchaseWindow] = await Promise.all([
        storeRepo.getWallet(userId),
        storeRepo.getTicketPackPurchaseWindow(userId, sinceIsoForCooldown),
      ]);
      if (!plainWallet) {
        throw new NotFoundError('User not found');
      }
      wallet = buildWalletResponse(
        plainWallet,
        buildTicketPurchaseCooldown(purchaseWindow.ticketCount, cooldownNow)
      );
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
