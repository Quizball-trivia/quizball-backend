import { config } from '../../core/config.js';
import { sql, type TransactionSql } from '../../db/index.js';

export type Plan = 'month' | 'year';
export const plans = { month: 499, year: 3999 } as const;
function localDatabase() {
  if (!config.DATABASE_URL || !URL.canParse(config.DATABASE_URL)) return false;
  const db = new URL(config.DATABASE_URL);
  return ['localhost', '127.0.0.1', '[::1]'].includes(db.hostname) && !db.searchParams.has('host');
}
export const premiumTestOn = () =>
  config.NODE_ENV === 'local' &&
  localDatabase() &&
  config.PREMIUM_TEST_ENABLED === true &&
  config.STRIPE_SECRET_KEY?.startsWith('sk_test_') === true;

export type Membership = {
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
  if (!premiumTestOn()) return undefined;
  const [row] = await q.unsafe<Membership[]>(
    `
    SELECT state='active' AND paid_until > now() AS active, plan, state,
           paid_until::text AS "paidUntil", cancel_at_end AS "cancelAtEnd"
    FROM premium_test_subscriptions WHERE user_id=$1`,
    [userId]
  );
  return row ?? { active: false, state: 'none', plan: null, paidUntil: null, cancelAtEnd: false };
}
