import type Stripe from 'stripe';
import { ExternalServiceError } from '../../core/errors.js';
import { config } from '../../core/config.js';

// Reject cross-environment credentials even on the legacy checkout path.
export function stripeMode() {
  const key = config.STRIPE_SECRET_KEY;
  // Stripe now issues new secret keys as rk_ (standard and restricted keys were unified); both are accepted.
  if (config.NODE_ENV === 'prod') return /^(sk|rk)_live_/.test(key ?? '') ? 'live' : null;
  if (config.NODE_ENV === 'staging' || config.NODE_ENV === 'local') {
    return /^(sk|rk)_test_/.test(key ?? '') ? 'test' : null;
  }
  return null;
}

export function checkoutConfigured() {
  if (config.NODE_ENV === 'local') return true;
  const origin = config.NODE_ENV === 'prod' ? 'https://quizball.io' : 'https://staging.quizball.io';
  return !!stripeMode() && !!config.STRIPE_ACCOUNT_ID?.startsWith('acct_') && !!config.STRIPE_WEBHOOK_SECRET?.startsWith('whsec_') &&
    [config.STRIPE_SUCCESS_URL, config.STRIPE_CANCEL_URL].every(
      url => url && URL.canParse(url) && new URL(url).origin === origin
    );
}

// Cache only successful identity checks for this Stripe client. A transient failure can be retried.
const verifiedAccounts = new WeakMap<Pick<Stripe, 'accounts'>, string>();
export async function verifyStripeAccount(client: Pick<Stripe, 'accounts'>) {
  const expected = config.STRIPE_ACCOUNT_ID;
  if (!expected && config.NODE_ENV === 'local') return;
  if (!expected) throw new ExternalServiceError('Stripe account not configured');
  if (verifiedAccounts.get(client) === expected) return;
  const account = await client.accounts.retrieve();
  if (account.id !== expected) throw new ExternalServiceError('Unexpected Stripe account');
  verifiedAccounts.set(client, expected);
}
