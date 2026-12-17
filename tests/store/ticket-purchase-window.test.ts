import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const beginMock = vi.fn();
const getProductBySlugInTxMock = vi.fn();
const getWalletForUpdateInTxMock = vi.fn();
const setWalletStateInTxMock = vi.fn();
const getTicketPackPurchaseWindowInTxMock = vi.fn();
const getTicketPackPurchaseWindowMock = vi.fn();
const createCompletedPurchaseInTxMock = vi.fn();
const insertTransactionLogInTxMock = vi.fn();
const insertTransactionLogMock = vi.fn();
const hydrateTicketsMock = vi.fn();

vi.mock('../../src/db/index.js', () => ({
  sql: {
    unsafe: async (query: string) => {
      if (query.includes('to_regclass')) return [{ installed: false }];
      throw new Error('Unexpected wallet query');
    },
    begin: (...args: unknown[]) => beginMock(...args),
  },
}));

vi.mock('../../src/core/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../src/modules/store/stripe.js', () => ({ stripe: {} }));

vi.mock('../../src/modules/store/store.repo.js', () => ({
  storeRepo: {
    getProductBySlugInTx: (...a: unknown[]) => getProductBySlugInTxMock(...a),
    getWalletForUpdateInTx: (...a: unknown[]) => getWalletForUpdateInTxMock(...a),
    setWalletStateInTx: (...a: unknown[]) => setWalletStateInTxMock(...a),
    getTicketPackPurchaseWindowInTx: (...a: unknown[]) => getTicketPackPurchaseWindowInTxMock(...a),
    getTicketPackPurchaseWindow: (...a: unknown[]) => getTicketPackPurchaseWindowMock(...a),
    createCompletedPurchaseInTx: (...a: unknown[]) => createCompletedPurchaseInTxMock(...a),
    insertTransactionLogInTx: (...a: unknown[]) => insertTransactionLogInTxMock(...a),
    insertTransactionLog: (...a: unknown[]) => insertTransactionLogMock(...a),
  },
}));

vi.mock('../../src/modules/store/ticket-refill.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/modules/store/ticket-refill.service.js')>();
  return {
    ...actual,
    ticketRefillService: {
      ...actual.ticketRefillService,
      hydrateTickets: (...a: unknown[]) => hydrateTicketsMock(...a),
    },
  };
});

function makeTicketPack(slug: string, tickets: number, priceCoins: number) {
  return {
    id: `prod-${slug}`,
    slug,
    type: 'ticket_pack',
    name: { en: `${tickets} Tickets` },
    description: { en: 'Tickets' },
    price_cents: priceCoins,
    currency: 'coins',
    metadata: { tickets },
    is_active: true,
    sort_order: 1,
    created_at: '2026-01-01T00:00:00.000Z',
  };
}

describe('storeService.purchaseWithCoins — no ticket sales for coins', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    beginMock.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) => work({ tx: true }));
    getWalletForUpdateInTxMock.mockResolvedValue({
      coins: 100_000,
      tickets: 0,
      // Fresh anchor so ticket hydration doesn't auto-refill the wallet
      // before the purchase (we want 0 tickets + full coin balance).
      tickets_refill_started_at: new Date(Date.now() - 60_000).toISOString(),
    });
    setWalletStateInTxMock.mockImplementation(async (_tx, _userId, state: { coins: number; tickets: number; ticketsRefillStartedAt: string | null }) => ({
      coins: state.coins,
      tickets: state.tickets,
      tickets_refill_started_at: state.ticketsRefillStartedAt,
    }));
    createCompletedPurchaseInTxMock.mockResolvedValue({ id: 'purchase-1' });
    insertTransactionLogInTxMock.mockResolvedValue({ id: 'log-1' });
    insertTransactionLogMock.mockResolvedValue({ id: 'log-fail-1' });
  });

  it.each([1, 3, 5])('refuses an active %i-ticket pack before any debit regardless of quoted price', async (count) => {
    const { storeService } = await import('../../src/modules/store/store.service.js');
    const pack = makeTicketPack('ticket_pack_' + count, count, 2000);
    getProductBySlugInTxMock.mockResolvedValue(pack);
    await expect(storeService.purchaseWithCoins('user-1', pack.slug, { maxPrice: 2000 }))
      .rejects.toMatchObject({ statusCode: 409, code: 'item_unavailable' });
    expect(getWalletForUpdateInTxMock).not.toHaveBeenCalled();
    expect(setWalletStateInTxMock).not.toHaveBeenCalled();
    expect(createCompletedPurchaseInTxMock).not.toHaveBeenCalled();
  });

  it('keeps the legacy wallet shape without a purchase-history lookup', async () => {
    const { storeService } = await import('../../src/modules/store/store.service.js');
    hydrateTicketsMock.mockResolvedValue({ coins: 1000, tickets: 3 });
    expect(await storeService.getWallet('user-1')).toMatchObject({
      tickets: 3,
      ticketPurchaseCooldown: { canBuy: false, ticketsRemainingInWindow: 0, remainingSeconds: 0, nextAvailableAt: null },
    });
    expect(getTicketPackPurchaseWindowMock).not.toHaveBeenCalled();
  });
});
