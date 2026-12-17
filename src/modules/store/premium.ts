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
  if (config.NODE_ENV === 'prod') return config.PREMIUM_LIVE_ENABLED && stripeMode() === 'live';
  return config.NODE_ENV === 'staging' && config.PREMIUM_TEST_ENABLED && stripeMode() === 'test';
}

// Only fixed identifiers can enter SQL. Never fall back to test records in production.
export const subscriptionTable = () =>
  config.NODE_ENV === 'prod' ? 'premium_subscriptions' : 'premium_test_subscriptions';

// Live subscribers keep their paid term and can cancel even when enrollment is disabled.
export const premiumRecordsEnabled = () => config.NODE_ENV === 'prod' || premiumEnabled();

export function premiumSalesOn() {
  if (!premiumEnabled()) return false;
  if (config.NODE_ENV === 'local') {
    const origin = config.PREMIUM_TEST_RETURN_ORIGIN;
    return URL.canParse(origin) && ['localhost', '127.0.0.1'].includes(new URL(origin).hostname);
  }
  if (config.NODE_ENV === 'staging' && config.PREMIUM_TEST_RETURN_ORIGIN !== 'https://staging.quizball.io') return false;
  return config.REAL_MONEY_ENABLED && checkoutConfigured();
}

export type Membership = {
  provider?: 'ios' | 'android';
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
  if (config.NATIVE_IAP_ENABLED) {
    const [native] = await q.unsafe<Membership[]>(`
      SELECT true AS active, 'active' AS state, platform AS provider, paid_until::text AS "paidUntil",
             CASE WHEN slug='premium_year' THEN 'year' ELSE 'month' END AS plan,
             NOT renewing AS "cancelAtEnd"
      FROM native_store_intents WHERE user_id=$1 AND sandbox=$2 AND paid_until>now() AND reference IS NOT NULL
      ORDER BY paid_until DESC LIMIT 1`, [userId, config.NODE_ENV !== 'prod']);
    if (native) return {...native, mode: config.NODE_ENV==='prod'?'live':'test', checkoutEnabled:false};
  }
  if (!premiumRecordsEnabled()) return undefined;
  const [row] = await q.unsafe<Omit<Membership, 'mode' | 'checkoutEnabled'>[]>(
    `
    SELECT state='active' AND paid_until > now() AS active, plan, state,
           paid_until::text AS "paidUntil", cancel_at_end AS "cancelAtEnd"
    FROM ${subscriptionTable()} WHERE user_id=$1`,
    [userId]
  );
  const checkoutEnabled = premiumSalesOn();
  if (!row && !checkoutEnabled) return undefined;
  return {
    mode: config.NODE_ENV === 'prod' ? 'live' : 'test',
    checkoutEnabled,
    ...(row ?? { active: false, state: 'none', plan: null, paidUntil: null, cancelAtEnd: false }),
  };
}
