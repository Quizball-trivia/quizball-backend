import { z } from 'zod';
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
import { coinPartsToDisplay } from './coin-amount.js';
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
  ManualAdjustmentInput,
  ManualAdjustmentResult,
  ProductMetadata,
  StoreInventoryItemResponse,
  StoreProductResponse,
  StorePurchaseRow,
  StoreProductRow,
  StoreTransactionLogRow,
  StoreWalletResponse,
  WalletRow,
} from './store.types.js';

const manualAdjustmentLogMetadataSchema = z.object({
  walletAfter: z.object({ coins: z.number().finite().nonnegative() }),
  inventoryApplied: z.array(manualInventoryGrantSchema),
});

// Web bundles and phone tabs cached before tickets were removed still read these
// fields and block ranked below 1 ticket, so every wallet reports a full,
// unbuyable balance until those clients are gone.
const LEGACY_CLIENT_TICKET_FIELDS = {
  tickets: 5,
  ticketPurchaseCooldown: { canBuy: false, nextAvailableAt: null, remainingSeconds: 0, ticketsRemainingInWindow: 0 },
} as const;

export function buildWalletResponse(wallet: Pick<WalletRow, 'coins' | 'coin_fraction_minor'>): StoreWalletResponse {
  return {
    coins: wallet.coin_fraction_minor == null ? wallet.coins : coinPartsToDisplay(wallet.coins, wallet.coin_fraction_minor),
    ...LEGACY_CLIENT_TICKET_FIELDS,
    ticketPurchaseCooldown: { ...LEGACY_CLIENT_TICKET_FIELDS.ticketPurchaseCooldown },
  };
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

function toStoreProductResponse(row: StoreProductRow): StoreProductResponse {
  return {
    id: row.id,
    slug: row.slug,
    type: row.type,
    name: parseI18nField(row.name),
    description: parseI18nField(row.description),
    priceCents: row.price_cents,
    currency: row.currency,
    metadata: parseProductMetadata(row),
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

export const storeService = {
  async listProducts(): Promise<{ items: StoreProductResponse[] }> {
    const rows = await storeRepo.listActiveProducts();
    return { items: rows.map(toStoreProductResponse) };
  },

  async createCheckoutSession(userId: string, productSlug: string): Promise<{ url: string }> {
    if (!stripe || !config.STRIPE_SUCCESS_URL || !config.STRIPE_CANCEL_URL) {
      throw new ExternalServiceError('Stripe is not configured');
    }

    const product = await storeRepo.getProductBySlug(productSlug);
    if (!product || !product.is_active) {
      throw new NotFoundError('Store product not found');
    }
    if (product.type !== 'coin_pack') {
      throw new BadRequestError('Only coin packs are purchasable via Stripe checkout');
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
    productSlug: string
  ): Promise<{ wallet: StoreWalletResponse }> {
    let productForError: StoreProductRow | null = null;

    try {
      const wallet = await sql.begin(async (tx) => {
        const product = await storeRepo.getProductBySlugInTx(tx, productSlug);
        productForError = product;

        if (!product || !product.is_active) {
          throw new NotFoundError('Store product not found');
        }

        if (product.type === 'coin_pack') {
          throw new BadRequestError('Coin packs must be purchased via Stripe checkout');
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
          case 'avatar':
          case 'chance_card': {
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

        return walletAfter;
      });

      return { wallet };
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

  async fulfillCheckout(stripeCheckoutId: string, paymentIntentId: string | null): Promise<void> {
    let purchaseForFailure: StorePurchaseRow | null = null;

    try {
      await sql.begin(async (tx) => {
        const completedPurchase = await storeRepo.markPurchaseCompletedInTx(
          tx,
          stripeCheckoutId,
          paymentIntentId
        );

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

          if (existingPurchase.status === 'completed') {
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

        let coinsDelta = 0;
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
      items: rows.map((row) => {
        return {
          inventoryId: row.inventory_id,
          productId: row.product_id,
          slug: row.product_slug,
          type: row.product_type,
          name: parseI18nField(row.product_name),
          description: parseI18nField(row.product_description),
          metadata: parseProductMetadataByType(
            row.product_type,
            row.product_metadata,
            { productId: row.product_id, slug: row.product_slug }
          ),
          quantity: row.quantity,
          acquiredAt: row.acquired_at,
        };
      }),
    };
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
            wallet: buildWalletResponse(parsed.data.walletAfter),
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
              wallet: buildWalletResponse(parsed.data.walletAfter),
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
