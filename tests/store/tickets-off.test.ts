import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import '../setup.js';

const beginMock = vi.hoisted(() => vi.fn());
const sqlTagMock = vi.hoisted(() => vi.fn());

vi.mock('../../src/db/index.js', () => ({
  sql: Object.assign((...args: unknown[]) => sqlTagMock(...args), {
    begin: (...args: unknown[]) => beginMock(...args),
    unsafe: async (query: string) => {
      if (query.includes('to_regclass')) return [{ installed: false }];
      throw new Error('Unexpected wallet query');
    },
  }),
}));

vi.mock('../../src/modules/store/store.repo.js', () => ({
  storeRepo: new Proxy({} as Record<string, Mock>, {
    get(target, key: string) {
      target[key] ??= vi.fn();
      return target[key];
    },
  }),
}));

vi.mock('../../src/modules/store/stripe.js', () => ({
  stripe: { checkout: { sessions: { create: vi.fn() } } },
}));

const { config } = await import('../../src/core/config.js');
const { storeRepo } = await import('../../src/modules/store/store.repo.js');
const { stripe } = await import('../../src/modules/store/stripe.js');
const { storeService, buildWalletResponse } = await import('../../src/modules/store/store.service.js');

const repo = storeRepo as unknown as Record<string, Mock>;
const ticketPack = {
  id: 'prod-ticket-1',
  slug: 'ticket_pack_1',
  type: 'ticket_pack',
  name: { en: 'One ticket' },
  description: { en: 'Tickets' },
  price_cents: 2000,
  currency: 'coins',
  metadata: { tickets: 1 },
  is_active: true,
  sort_order: 1,
  created_at: '2026-01-01T00:00:00.000Z',
};
const avatar = { ...ticketPack, id: 'prod-avatar-1', slug: 'hair_test', type: 'avatar', metadata: { slot: 'hair', avatarPartId: 'hair_test', assetUrl: '/avatars/hair_test.png' } };
const walletRow = { coins: 3000, coin_fraction_minor: 0, coin_debt_minor: 0, tickets: 2, tickets_refill_started_at: null };

function expectNoDbWrites(): void {
  expect(beginMock).not.toHaveBeenCalled();
  expect(sqlTagMock).not.toHaveBeenCalled();
  for (const [name, fn] of Object.entries(repo)) {
    if (/^(set|add|adjust|upsert|compareAndSet|create|mark|insert)/.test(name)) expect(fn, name).not.toHaveBeenCalled();
  }
}

describe('SEASON3_TICKETS_OFF', () => {
  const previous = { ticketsOff: config.SEASON3_TICKETS_OFF, items: config.SEASON3_ITEMS_ENABLED, realMoney: config.REAL_MONEY_ENABLED };

  beforeEach(() => {
    vi.clearAllMocks();
    for (const fn of Object.values(repo)) fn.mockReset();
    config.SEASON3_ITEMS_ENABLED = false;
    config.REAL_MONEY_ENABLED = false;
    config.STRIPE_SUCCESS_URL = 'http://localhost:3000/store?purchase=success';
    config.STRIPE_CANCEL_URL = 'http://localhost:3000/store?purchase=cancelled';
    beginMock.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) => work({ tx: true }));
  });
  afterEach(() => {
    config.SEASON3_TICKETS_OFF = previous.ticketsOff;
    config.SEASON3_ITEMS_ENABLED = previous.items;
    config.REAL_MONEY_ENABLED = previous.realMoney;
  });

  describe('switch on', () => {
    beforeEach(() => {
      config.SEASON3_TICKETS_OFF = true;
    });

    it('consumeRankedTickets reports success with no transaction, lock or write', async () => {
      await expect(storeService.consumeRankedTickets(['u-empty', 'u-two'])).resolves.toEqual({ wallets: {} });
      expect(Object.values(repo).every((fn) => fn.mock.calls.length === 0)).toBe(true);
      expectNoDbWrites();
    });

    it('refundRankedTickets reports success with no transaction, lock or write', async () => {
      await expect(storeService.refundRankedTickets(['u-1', 'u-2'])).resolves.toEqual({ wallets: {} });
      expect(Object.values(repo).every((fn) => fn.mock.calls.length === 0)).toBe(true);
      expectNoDbWrites();
    });

    it('getWallet is one plain read (no ticket hydration, no purchase window) and carries ticketsEnabled false', async () => {
      repo.getWallet.mockResolvedValue(walletRow);
      const wallet = await storeService.getWallet('u-1');
      expect(wallet).toEqual({
        coins: 3000,
        tickets: 2,
        ticketPurchaseCooldown: { canBuy: false, nextAvailableAt: null, remainingSeconds: 0, ticketsRemainingInWindow: 0 },
        ticketsEnabled: false,
      });
      expect(repo.getWallet).toHaveBeenCalledTimes(1);
      expect(repo.getTicketPackPurchaseWindow).not.toHaveBeenCalled();
      expect(repo.getTicketPackPurchaseWindowInTx).not.toHaveBeenCalled();
      expectNoDbWrites();
    });

    it('GET /store/products hides ticket packs and keeps the rest', async () => {
      repo.listActiveProducts.mockResolvedValue([ticketPack, avatar]);
      const { items } = await storeService.listProducts();
      expect(items.map((item) => item.slug)).toEqual(['hair_test']);
    });

    it('a coin purchase of a ticket pack is refused with item_unavailable before the wallet is locked', async () => {
      repo.getProductBySlugInTx.mockResolvedValue(ticketPack);
      await expect(storeService.purchaseWithCoins('u-1', 'ticket_pack_1')).rejects.toMatchObject({
        statusCode: 409,
        code: 'item_unavailable',
      });
      expect(repo.getWalletForUpdateInTx).not.toHaveBeenCalled();
      expect(repo.adjustWalletInTx).not.toHaveBeenCalled();
      expect(repo.setWalletStateInTx).not.toHaveBeenCalled();
      expect(repo.createCompletedPurchaseInTx).not.toHaveBeenCalled();
    });

    it('a cash checkout of a ticket pack is refused with item_unavailable before Stripe', async () => {
      repo.getProductBySlug.mockResolvedValue({ ...ticketPack, currency: 'usd', price_cents: 199 });
      await expect(storeService.createCheckoutSession('u-1', 'ticket_pack_1')).rejects.toMatchObject({
        statusCode: 409,
        code: 'item_unavailable',
      });
      expect(repo.createPurchase).not.toHaveBeenCalled();
      expect(stripe!.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it('every wallet response built by the store carries ticketsEnabled false', () => {
      expect(buildWalletResponse(walletRow))
        .toMatchObject({ ticketsEnabled: false });
    });
  });

  describe('switch off (today)', () => {
    beforeEach(() => {
      config.SEASON3_TICKETS_OFF = false;
    });

    it('wallet payload keys are exactly today\'s', async () => {
      repo.getWalletInTx.mockResolvedValue(walletRow);
      repo.getTicketPackPurchaseWindow.mockResolvedValue({ ticketCount: 0, oldest_purchased_at: null });
      const wallet = await storeService.getWallet('u-1');
      expect(Object.keys(wallet).sort()).toEqual(['coins', 'ticketPurchaseCooldown', 'tickets']);
      expect(wallet.ticketPurchaseCooldown).toEqual({ canBuy: false, nextAvailableAt: null, remainingSeconds: 0, ticketsRemainingInWindow: 0 });
    });

    it('hides coin ticket packs even while ranked costs a ticket', async () => {
      repo.listActiveProducts.mockResolvedValue([ticketPack, avatar]);
      const { items } = await storeService.listProducts();
      expect(items.map((item) => item.slug)).toEqual(['hair_test']);
    });

    it('consumeRankedTickets still runs the ticket transaction', async () => {
      repo.getWalletInTx.mockResolvedValue({ ...walletRow, tickets: 0 });
      repo.getTicketPackPurchaseWindowInTx.mockResolvedValue({ ticketCount: 0, oldest_purchased_at: null });
      await expect(storeService.consumeRankedTickets(['u-empty'])).resolves.toBeNull();
      expect(beginMock).toHaveBeenCalledTimes(1);
    });
  });
});
