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
    config.SEASON3_ITEMS_ENABLED = false;
    config.REAL_MONEY_ENABLED = true;
  });

  it('cash switch off with Season 3 on: the legacy Stripe path is refused before Stripe', async () => {
    config.REAL_MONEY_ENABLED = false;
    config.SEASON3_ITEMS_ENABLED = true;
    (storeRepo.getProductBySlug as Mock).mockResolvedValue({
      id: 'prod-c', slug: 'chance_fifty', type: 'chance_card', name: { en: '50/50' }, description: {}, price_cents: 2000,
      currency: 'coins', metadata: { effect: 'fifty_fifty' }, is_active: true, sort_order: 50, created_at: '2026-01-01T00:00:00.000Z',
    });
    await expect(storeService.createCheckoutSession('user-1', 'chance_fifty')).rejects.toMatchObject({ statusCode: 403, code: 'feature_disabled' });
    expect(stripe!.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it('Season 3 and cash both off (prod today): the legacy coin pack checkout works exactly as before', async () => {
    config.REAL_MONEY_ENABLED = false;
    config.SEASON3_ITEMS_ENABLED = false;
    (storeRepo.getProductBySlug as Mock).mockResolvedValue({
      id: 'prod-1', slug: 'coin_pack_100', type: 'coin_pack', name: { en: '100 Coins' }, description: { en: 'Coins' }, price_cents: 99,
      currency: 'usd', metadata: { coins: 100 }, is_active: true, sort_order: 1, created_at: '2026-01-01T00:00:00.000Z',
    });
    (storeRepo.createPurchase as Mock).mockResolvedValue({ id: 'purchase-1', user_id: 'user-1', product_id: 'prod-1' });
    (stripe!.checkout.sessions.create as Mock).mockResolvedValue({ id: 'cs_test_legacy', url: 'https://checkout.stripe.com/c/pay/cs_test_legacy' });
    (storeRepo.insertTransactionLog as Mock).mockResolvedValue({ id: 'log-1' });
    const result = await storeService.createCheckoutSession('user-1', 'coin_pack_100');
    expect(result.url).toContain('cs_test_legacy');
    expect(stripe!.checkout.sessions.create).toHaveBeenCalledTimes(1);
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
      .rejects.toMatchObject<AppError>({ statusCode: 409, code: 'item_unavailable' });

    expect(stripe!.checkout.sessions.create).not.toHaveBeenCalled();
    expect(storeRepo.createPurchase).not.toHaveBeenCalled();
  });

  it('getWallet reports the fixed legacy ticket fields so old clients never block ranked', async () => {
    (storeRepo.getWallet as Mock).mockResolvedValue({ coins: 40, coin_fraction_minor: 50 });

    const wallet = await storeService.getWallet('user-1');
    expect(wallet).toEqual({
      coins: 40.5,
      tickets: 5,
      ticketPurchaseCooldown: { canBuy: false, nextAvailableAt: null, remainingSeconds: 0, ticketsRemainingInWindow: 0 },
      ticketsEnabled: false,
    });
    expect(wallet).not.toHaveProperty('premium');
  });

  it('listProducts never lists a ticket pack, even one still switched on', async () => {
    const row = (id: string, slug: string, type: string, currency: string, metadata: object) => ({
      id, slug, type, name: { en: slug }, description: {}, price_cents: 199, currency, metadata, is_active: true,
      sort_order: 1, created_at: '2026-01-01T00:00:00.000Z',
    });
    (storeRepo.listActiveProducts as Mock).mockResolvedValue([
      row('p-1', 'coin_pack_100', 'coin_pack', 'usd', { coins: 100 }),
      row('p-2', 'ticket_pack_1', 'ticket_pack', 'coins', { tickets: 1 }),
      row('p-3', 'ticket_pack_25', 'ticket_pack', 'usd', { tickets: 25 }),
    ]);

    const { items } = await storeService.listProducts();
    expect(items.map((item) => item.slug)).toEqual(['coin_pack_100']);
  });

  it('getWallet with Season 3 on adds the coin debt and tells Season 3 clients tickets are off', async () => {
    config.SEASON3_ITEMS_ENABLED = true;
    (storeRepo.getWallet as Mock).mockResolvedValue({ coins: 40, coin_fraction_minor: 0, coin_debt_minor: '250' });

    await expect(storeService.getWallet('user-1')).resolves.toEqual({
      coins: 40,
      coinDebt: 2.5,
      tickets: 5,
      ticketPurchaseCooldown: { canBuy: false, nextAvailableAt: null, remainingSeconds: 0, ticketsRemainingInWindow: 0 },
      ticketsEnabled: false,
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

  it('applyManualAdjustment replay with Season 3 on returns the stored coin debt', async () => {
    config.SEASON3_ITEMS_ENABLED = true;
    (storeRepo.findManualAdjustmentSuccessByIdempotencyKey as Mock).mockResolvedValue({
      id: 'log-2',
      metadata: { walletAfter: { coins: 80.25, coinDebt: 125.5 }, inventoryApplied: [] },
    });

    const result = await storeService.applyManualAdjustment('admin-user', {
      userId: '11111111-1111-1111-1111-111111111111',
      reason: 'idempotent retry',
      idempotencyKey: 'manual-adjustment-2',
      coinsDelta: 10,
    });

    expect(result).toMatchObject({ applied: false, wallet: { coins: 80.25, coinDebt: 125.5, tickets: 5 } });
    expect(storeRepo.setCoinsInTx).not.toHaveBeenCalled();
  });

  it('applyManualAdjustment replay of a receipt without a recorded debt reports no debt rather than zero', async () => {
    config.SEASON3_ITEMS_ENABLED = true;
    (storeRepo.findManualAdjustmentSuccessByIdempotencyKey as Mock).mockResolvedValue({
      id: 'log-3',
      metadata: { walletAfter: { coins: 60 }, inventoryApplied: [] },
    });

    const result = await storeService.applyManualAdjustment('admin-user', {
      userId: '11111111-1111-1111-1111-111111111111',
      reason: 'idempotent retry',
      idempotencyKey: 'manual-adjustment-3',
      coinsDelta: 10,
    });

    expect(result.wallet).toMatchObject({ coins: 60, tickets: 5 });
    expect(result.wallet).not.toHaveProperty('coinDebt');
  });
});
