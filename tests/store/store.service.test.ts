import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { AppError, ExternalServiceError } from '../../src/core/errors.js';
import { config } from '../../src/core/config.js';
import '../setup.js';

vi.mock('../../src/modules/store/store.repo.js', () => ({
  storeRepo: {
    listActiveProducts: vi.fn(),
    getProductBySlug: vi.fn(),
    getProductBySlugInTx: vi.fn(),
    getProductById: vi.fn(),
    getProductByIdInTx: vi.fn(),
    createPurchase: vi.fn(),
    updatePurchaseStripeCheckoutId: vi.fn(),
    markPurchaseFailed: vi.fn(),
    getPurchaseByStripeCheckoutId: vi.fn(),
    getPurchaseByStripeCheckoutIdInTx: vi.fn(),
    markPurchaseCompletedInTx: vi.fn(),
    getWallet: vi.fn(),
    getWalletForUpdateInTx: vi.fn(),
    adjustWalletInTx: vi.fn(),
    addCoinsInTx: vi.fn(),
    setCoinsInTx: vi.fn(),
    upsertInventoryInTx: vi.fn(),
    listInventoryWithProducts: vi.fn(),
    insertTransactionLog: vi.fn(),
    insertTransactionLogInTx: vi.fn(),
    findManualAdjustmentSuccessByIdempotencyKey: vi.fn(),
    listTransactionLogs: vi.fn(),
  },
}));

vi.mock('../../src/modules/store/stripe.js', () => ({
  stripe: {
    checkout: {
      sessions: {
        create: vi.fn(),
      },
    },
  },
}));

import { storeRepo } from '../../src/modules/store/store.repo.js';
import { stripe } from '../../src/modules/store/stripe.js';
import { storeService } from '../../src/modules/store/store.service.js';

describe('storeService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    config.STRIPE_SUCCESS_URL = 'http://localhost:3000/store?purchase=success';
    config.STRIPE_CANCEL_URL = 'http://localhost:3000/store?purchase=cancelled';
  });

  it('createCheckoutSession logs successful checkout creation', async () => {
    (storeRepo.getProductBySlug as Mock).mockResolvedValue({
      id: 'prod-1',
      slug: 'coin_pack_100',
      type: 'coin_pack',
      name: { en: '100 Coins' },
      description: { en: 'Coins' },
      price_cents: 99,
      currency: 'usd',
      metadata: { coins: 100 },
      is_active: true,
      sort_order: 1,
      created_at: '2026-01-01T00:00:00.000Z',
    });
    (storeRepo.createPurchase as Mock).mockResolvedValue({
      id: 'purchase-1',
      user_id: 'user-1',
      product_id: 'prod-1',
    });
    (stripe!.checkout.sessions.create as Mock).mockResolvedValue({
      id: 'cs_test_123',
      url: 'https://checkout.stripe.com/c/pay/cs_test_123',
    });
    (storeRepo.insertTransactionLog as Mock).mockResolvedValue({ id: 'log-1' });

    const result = await storeService.createCheckoutSession('user-1', 'coin_pack_100');

    expect(result.url).toContain('checkout.stripe.com');
    expect(storeRepo.updatePurchaseStripeCheckoutId).toHaveBeenCalledWith('purchase-1', 'cs_test_123');
    expect(storeRepo.insertTransactionLog).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'checkout_session_created',
        outcome: 'success',
        purchaseId: 'purchase-1',
      })
    );
  });

  it('createCheckoutSession marks purchase failed and logs when Stripe create fails', async () => {
    (storeRepo.getProductBySlug as Mock).mockResolvedValue({
      id: 'prod-1',
      slug: 'coin_pack_100',
      type: 'coin_pack',
      name: { en: '100 Coins' },
      description: { en: 'Coins' },
      price_cents: 99,
      currency: 'usd',
      metadata: { coins: 100 },
      is_active: true,
      sort_order: 1,
      created_at: '2026-01-01T00:00:00.000Z',
    });
    (storeRepo.createPurchase as Mock).mockResolvedValue({
      id: 'purchase-1',
      user_id: 'user-1',
      product_id: 'prod-1',
    });
    (stripe!.checkout.sessions.create as Mock).mockRejectedValue(new Error('Stripe unavailable'));
    (storeRepo.insertTransactionLog as Mock).mockResolvedValue({ id: 'log-1' });

    await expect(storeService.createCheckoutSession('user-1', 'coin_pack_100'))
      .rejects
      .toBeInstanceOf(ExternalServiceError);

    expect(storeRepo.markPurchaseFailed).toHaveBeenCalledWith('purchase-1');
    expect(storeRepo.insertTransactionLog).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'checkout_session_failed',
        outcome: 'failure',
      })
    );
  });

  it('createCheckoutSession refuses ticket packs: they are no longer sold', async () => {
    (storeRepo.getProductBySlug as Mock).mockResolvedValue({
      id: 'prod-ticket-1',
      slug: 'ticket_pack_1',
      type: 'ticket_pack',
      name: { en: 'Pack' },
      description: { en: 'Pack' },
      price_cents: 199,
      currency: 'usd',
      metadata: {},
      is_active: true,
      sort_order: 1,
      created_at: '2026-01-01T00:00:00.000Z',
    });

    await expect(storeService.createCheckoutSession('user-1', 'ticket_pack_1'))
      .rejects.toMatchObject<AppError>({ statusCode: 400 });

    expect(stripe!.checkout.sessions.create).not.toHaveBeenCalled();
    expect(storeRepo.createPurchase).not.toHaveBeenCalled();
  });

  it('getWallet reports the fixed legacy ticket fields so old clients never block ranked', async () => {
    (storeRepo.getWallet as Mock).mockResolvedValue({ coins: 40, coin_fraction_minor: 50 });

    await expect(storeService.getWallet('user-1')).resolves.toEqual({
      coins: 40.5,
      tickets: 5,
      ticketPurchaseCooldown: { canBuy: false, nextAvailableAt: null, remainingSeconds: 0, ticketsRemainingInWindow: 0 },
    });
  });

  it('getWallet throws NotFound for a missing user', async () => {
    (storeRepo.getWallet as Mock).mockResolvedValue(null);

    await expect(storeService.getWallet('ghost')).rejects.toMatchObject<AppError>({ statusCode: 404 });
  });

  it('applyManualAdjustment returns existing successful idempotent result', async () => {
    (storeRepo.findManualAdjustmentSuccessByIdempotencyKey as Mock).mockResolvedValue({
      id: 'log-1',
      metadata: {
        walletAfter: {
          coins: 120,
          tickets: 0,
          ticketPurchaseCooldown: { canBuy: true, nextAvailableAt: null, remainingSeconds: 0, ticketsRemainingInWindow: 5 },
        },
        inventoryApplied: [{ productSlug: 'chance_card_5050', quantity: 1 }],
      },
    });

    const result = await storeService.applyManualAdjustment('admin-user', {
      userId: '11111111-1111-1111-1111-111111111111',
      reason: 'idempotent retry',
      idempotencyKey: 'manual-adjustment-1',
      coinsDelta: 50,
    });

    expect(result.applied).toBe(false);
    // A replay of a pre-removal adjustment must not hand old clients its stored 0-ticket balance.
    expect(result.wallet).toMatchObject({ coins: 120, tickets: 5 });
    for (const write of [
      storeRepo.getWalletForUpdateInTx,
      storeRepo.setCoinsInTx,
      storeRepo.adjustWalletInTx,
      storeRepo.upsertInventoryInTx,
      storeRepo.insertTransactionLog,
      storeRepo.insertTransactionLogInTx,
    ]) {
      expect(write).not.toHaveBeenCalled();
    }
  });
});
