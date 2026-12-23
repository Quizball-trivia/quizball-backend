import Stripe from 'stripe';
import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { stripe as defaultStripe } from '../store/stripe.js';
import { stripeMode, verifyStripeAccount } from '../store/stripe-mode.js';

/**
 * What only Stripe knows, for HQ → Money: its fees, what is on the balance, and what was paid out to the bank. Read
 * live (read-only calls). Each part answers on its own: the key may be allowed to read one and not another.
 */

export type StripeClient = Pick<Stripe, 'accounts' | 'balance' | 'payouts' | 'balanceTransactions'>;

/** `no_permission`: the restricted key lacks this read right (set in the Stripe dashboard). */
export type Part<T> = ({ status: 'ok' } & T) | { status: 'no_permission' | 'error' };

/** Minor units of `currency` (the currency Stripe settles in, not always USD). */
export interface Money { currency: string; amount: number }

export interface StripeActivity {
  currency: string;
  payments: number;
  charged: number;
  /** Refunds and disputes as money leaving (0 or less; a refund that failed or a dispute won comes back). */
  refunded: number;
  disputed: number;
  /** Stripe's own cost, 0 or more. */
  fees: number;
  other: number;
  /** charged + refunded + disputed + other - fees: what was left for us, before payouts. */
  net: number;
}

export interface StripePayout { id: string; amount: number; currency: string; status: string; arrivesAt: string }

export interface StripeMoney {
  mode: 'live' | 'test' | null;
  dashboardUrl: string | null;
  fetchedAt: string;
  balance: Part<{ available: Money[]; pending: Money[] }>;
  payouts: Part<{ items: StripePayout[] }>;
  activity: Part<{ currencies: StripeActivity[]; /** More transactions than are read: the figures are too low. */ partial: boolean }>;
}

const MAX_TRANSACTIONS = 2_000;
const REQUEST = { timeout: 10_000, maxNetworkRetries: 1 };
/** Money moving between the balance and our bank is not income or cost. */
const MOVES = new Set(['payout', 'payout_reversal', 'payout_minimum_balance_hold', 'payout_minimum_balance_release', 'topup', 'topup_reversal']);
const REFUNDS = new Set(['refund', 'refund_failure', 'partial_capture_reversal']);
const DISPUTES = new Set(['dispute', 'dispute_reversal']);

type Transaction = Pick<Stripe.BalanceTransaction, 'amount' | 'currency' | 'fee' | 'net' | 'reporting_category'>;

/** Pure (exported for tests): Stripe's balance transactions summed per settlement currency, the biggest first. */
export function sumActivity(transactions: readonly Transaction[]): StripeActivity[] {
  const by = new Map<string, StripeActivity>();
  for (const t of transactions) {
    const kind = t.reporting_category;
    if (MOVES.has(kind)) continue;
    const currency = t.currency.toUpperCase();
    const sum = by.get(currency) ?? { currency, payments: 0, charged: 0, refunded: 0, disputed: 0, fees: 0, other: 0, net: 0 };
    by.set(currency, sum);
    sum.net += t.net;
    sum.fees += t.fee;
    if (kind === 'charge') {
      sum.payments += 1;
      sum.charged += t.amount;
    } else if (REFUNDS.has(kind)) sum.refunded += t.amount;
    else if (DISPUTES.has(kind)) sum.disputed += t.amount;
    else if (kind === 'fee') sum.fees -= t.amount;
    else sum.other += t.amount;
  }
  return [...by.values()].sort((a, b) => b.charged - a.charged || a.currency.localeCompare(b.currency));
}

const money = (rows: Array<{ amount: number; currency: string }>): Money[] =>
  rows.map((r) => ({ currency: r.currency.toUpperCase(), amount: r.amount }));

async function part<T extends object>(name: string, read: () => Promise<T>): Promise<Part<T>> {
  try {
    return { status: 'ok', ...(await read()) };
  } catch (error) {
    if (error instanceof Stripe.errors.StripePermissionError) return { status: 'no_permission' };
    // The error's own text may quote the key: only its type and code are logged.
    const { type, code } = error as { type?: string; code?: string };
    logger.warn({ part: name, type, code }, 'hq money: Stripe could not be read');
    return { status: 'error' };
  }
}

/** Balance, last payouts, and income and fees since `since`. */
export async function readStripeMoney(since: Date, client: StripeClient | null = defaultStripe, now: Date = new Date()): Promise<StripeMoney> {
  const mode = stripeMode();
  const fetchedAt = now.toISOString();
  if (!client || !mode) {
    return { mode: null, dashboardUrl: null, fetchedAt, balance: { status: 'error' }, payouts: { status: 'error' }, activity: { status: 'error' } };
  }
  try {
    // Never another account's money, even with a valid key of the right mode (as the checkout does before a sale).
    await verifyStripeAccount(client);
  } catch (error) {
    logger.error({ type: (error as { type?: string }).type }, 'hq money: the Stripe account could not be confirmed');
    return { mode, dashboardUrl: null, fetchedAt, balance: { status: 'error' }, payouts: { status: 'error' }, activity: { status: 'error' } };
  }
  const account = config.STRIPE_ACCOUNT_ID?.startsWith('acct_') ? `${config.STRIPE_ACCOUNT_ID}/` : '';
  const [balance, payouts, activity] = await Promise.all([
    part('balance', async () => {
      const b = await client.balance.retrieve({}, REQUEST);
      return { available: money(b.available), pending: money(b.pending) };
    }),
    part('payouts', async () => {
      const page = await client.payouts.list({ limit: 10 }, REQUEST);
      return {
        items: page.data.map((p) => ({
          id: p.id, amount: p.amount, currency: p.currency.toUpperCase(), status: p.status, arrivesAt: new Date(p.arrival_date * 1000).toISOString(),
        })),
      };
    }),
    part('activity', async () => {
      const transactions = await client.balanceTransactions
        .list({ created: { gte: Math.floor(since.getTime() / 1000) }, limit: 100 }, REQUEST)
        .autoPagingToArray({ limit: MAX_TRANSACTIONS + 1 });
      return { currencies: sumActivity(transactions.slice(0, MAX_TRANSACTIONS)), partial: transactions.length > MAX_TRANSACTIONS };
    }),
  ]);
  return { mode, dashboardUrl: `https://dashboard.stripe.com/${account}${mode === 'test' ? 'test/' : ''}`, fetchedAt, balance, payouts, activity };
}
