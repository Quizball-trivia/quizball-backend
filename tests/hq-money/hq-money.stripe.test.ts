import Stripe from 'stripe';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

vi.mock('../../src/modules/store/stripe.js', () => ({ stripe: null }));
const { config } = await import('../../src/core/config.js');
const { readStripeMoney, sumActivity } = await import('../../src/modules/hq-money/hq-money.stripe.js');

const tx = (reporting_category: string, amount: number, fee = 0, currency = 'usd') => ({ reporting_category, amount, fee, net: amount - fee, currency });

describe('sumActivity', () => {
  it('adds up to what was left for us, payouts left out', () => {
    const [usd, eur] = sumActivity([
      tx('charge', 999, 59), tx('charge', 149, 34), tx('refund', -999), tx('dispute', -149, 1500), tx('dispute_reversal', 149),
      tx('fee', -200), tx('other_adjustment', 10), tx('payout', -500), tx('charge', 100, 5, 'eur'),
    ]);
    expect(usd).toEqual({ currency: 'USD', payments: 2, charged: 1148, refunded: -999, disputed: 0, fees: 1793, other: 10, net: -1634 });
    expect(usd!.charged + usd!.refunded + usd!.disputed + usd!.other - usd!.fees).toBe(usd!.net);
    expect(eur).toMatchObject({ currency: 'EUR', charged: 100, net: 95 });
    expect(sumActivity([])).toEqual([]);
  });
});

describe('readStripeMoney', () => {
  const key = config.STRIPE_SECRET_KEY;
  const account = config.STRIPE_ACCOUNT_ID;
  const env = config.NODE_ENV;
  afterEach(() => { config.STRIPE_SECRET_KEY = key; config.STRIPE_ACCOUNT_ID = account; config.NODE_ENV = env; });
  const client = (over: object = {}, transactions: unknown[] = []) => ({
    accounts: { retrieve: async () => ({ id: 'acct_x' }) },
    balance: { retrieve: async () => ({ available: [{ amount: 500, currency: 'usd' }], pending: [{ amount: 90, currency: 'usd' }] }) },
    payouts: { list: async () => ({ data: [{ id: 'po_1', amount: 400, currency: 'usd', status: 'paid', arrival_date: 1_766_275_200 }] }) },
    balanceTransactions: { list: vi.fn(() => ({ autoPagingToArray: async () => transactions })) },
    ...over,
  });
  const use = (nodeEnv: string, secret: string) => { config.NODE_ENV = nodeEnv as typeof env; config.STRIPE_SECRET_KEY = secret; config.STRIPE_ACCOUNT_ID = 'acct_x'; };
  const since = new Date('2026-12-14T20:00:00Z');

  it('reads the balance, payouts and activity since the first day', async () => {
    use('prod', 'rk_live_x');
    const c = client({}, [tx('charge', 999, 59)]);
    const s = await readStripeMoney(since, c as never);
    expect(s).toMatchObject({
      mode: 'live', dashboardUrl: 'https://dashboard.stripe.com/acct_x/',
      balance: { status: 'ok', available: [{ currency: 'USD', amount: 500 }], pending: [{ currency: 'USD', amount: 90 }] },
      payouts: { status: 'ok', items: [{ id: 'po_1', amount: 400, status: 'paid', arrivesAt: '2025-12-21T00:00:00.000Z' }] },
      activity: { status: 'ok', partial: false, currencies: [{ charged: 999, net: 940 }] },
    });
    expect(c.balanceTransactions.list).toHaveBeenCalledWith({ created: { gte: since.getTime() / 1000 }, limit: 100 }, expect.anything());
  });

  it('says which part the key may not read, and still answers the others', async () => {
    use('staging', 'rk_test_x');
    const s = await readStripeMoney(since, client({
      balance: { retrieve: async () => { throw new Stripe.errors.StripePermissionError({ message: 'no', type: 'invalid_request_error' }); } },
      payouts: { list: async () => { throw new Error('timeout'); } },
    }) as never);
    expect(s.balance).toEqual({ status: 'no_permission' });
    expect(s.payouts).toEqual({ status: 'error' });
    expect(s.activity).toMatchObject({ status: 'ok', currencies: [] });
    expect(s.dashboardUrl).toBe('https://dashboard.stripe.com/acct_x/test/');
  });

  it('never shows another account\'s money', async () => {
    use('prod', 'rk_live_x');
    const c = client({ accounts: { retrieve: async () => ({ id: 'acct_other' }) } });
    expect(await readStripeMoney(since, c as never)).toMatchObject({ dashboardUrl: null, balance: { status: 'error' }, activity: { status: 'error' } });
    expect(c.balanceTransactions.list).not.toHaveBeenCalled();
  });

  it('flags figures cut short, and reads nothing with a key of the wrong mode', async () => {
    use('prod', 'rk_live_x');
    const many = Array.from({ length: 2001 }, () => tx('charge', 1));
    expect((await readStripeMoney(since, client({}, many) as never)).activity).toMatchObject({ partial: true, currencies: [{ payments: 2000 }] });
    use('prod', 'sk_test_x');
    const c = client();
    expect(await readStripeMoney(since, c as never)).toMatchObject({ mode: null, balance: { status: 'error' } });
    expect(c.balanceTransactions.list).not.toHaveBeenCalled();
  });
});
