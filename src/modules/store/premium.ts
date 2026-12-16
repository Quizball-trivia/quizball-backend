import { stripeMode, checkoutConfigured } from './stripe-mode.js';
import { config } from '../../core/config.js';
import { sql, type TransactionSql } from '../../db/index.js';

export type Plan = 'month' | 'year';
export const plans = { month: 499, year: 3999 } as const;
function localDatabase() {
  if (!config.DATABASE_URL || !URL.canParse(config.DATABASE_URL)) return false;
  const db = new URL(config.DATABASE_URL);
  return ['localhost', '127.0.0.1', '[::1]'].includes(db.hostname) && !db.searchParams.has('host');
}
export function premiumEnabled() {
  if (config.NODE_ENV === 'local') {
    return localDatabase() && config.PREMIUM_TEST_ENABLED && stripeMode() === 'test';
  }
  if (!checkoutConfigured()) return false;
  if (config.NODE_ENV === 'prod') return config.PREMIUM_LIVE_ENABLED && stripeMode() === 'live';
  return config.NODE_ENV === 'staging' && config.PREMIUM_TEST_ENABLED && stripeMode() === 'test' &&
    config.PREMIUM_TEST_RETURN_ORIGIN === 'https://staging.quizball.io';
}

// Only fixed identifiers can enter SQL. Never fall back to test records in production.
export const subscriptionTable = () =>
  config.NODE_ENV === 'prod' ? 'premium_subscriptions' : 'premium_test_subscriptions';

export const premiumSalesOn = () => config.NODE_ENV === 'local' || config.REAL_MONEY_ENABLED;

export type Membership = {
  mode?: 'test' | 'live';
  checkoutEnabled?: boolean;
  active: boolean;
  plan: Plan | null;
  state: string;
  paidUntil: string | null;
  cancelAtEnd: boolean;
};

export async function membership(
  userId: string,
  q: TransactionSql | typeof sql = sql
): Promise<Membership | undefined> {
  if (!premiumEnabled()) return undefined;
  const [row] = await q.unsafe<Omit<Membership, 'mode' | 'checkoutEnabled'>[]>(
    `
    SELECT state='active' AND paid_until > now() AS active, plan, state,
           paid_until::text AS "paidUntil", cancel_at_end AS "cancelAtEnd"
    FROM ${subscriptionTable()} WHERE user_id=$1`,
    [userId]
  );
  return {
    mode: config.NODE_ENV === 'prod' ? 'live' : 'test',
    checkoutEnabled: premiumSalesOn(),
    ...(row ?? { active: false, state: 'none', plan: null, paidUntil: null, cancelAtEnd: false }),
  };
}
