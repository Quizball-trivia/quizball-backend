import { describe, expect, it } from 'vitest';
import '../setup.js';
import { config } from '../../src/core/config.js';
import { checkoutConfigured, stripeMode, verifyStripeAccount } from '../../src/modules/store/stripe-mode.js';

describe('Hosted Stripe environments', () => {
  it('refuses a key for another account and retries after a failed identity check', async () => {
    const previous = config.STRIPE_ACCOUNT_ID;
    let id = 'acct_wrong';
    const client = { accounts: { retrieve: async () => ({ id }) } } as unknown as Parameters<typeof verifyStripeAccount>[0];
    try {
      config.STRIPE_ACCOUNT_ID = 'acct_expected';
      await expect(verifyStripeAccount(client)).rejects.toThrow('Unexpected Stripe account');
      id = 'acct_expected';
      await expect(verifyStripeAccount(client)).resolves.toBeUndefined();
    } finally {
      config.STRIPE_ACCOUNT_ID = previous;
    }
  });
  it.each(['staging', 'prod'] as const)('isolates %s keys and return URLs', (env) => {
    const before = { ...config };
    const live = env === 'prod';
    const origin = live ? 'https://quizball.io' : 'https://staging.quizball.io';
    try {
      Object.assign(config, {
        NODE_ENV: env,
        STRIPE_SECRET_KEY: live ? 'sk_live_fixture' : 'sk_test_fixture',
        STRIPE_WEBHOOK_SECRET: 'whsec_fixture',
        STRIPE_ACCOUNT_ID: 'acct_fixture',
        STRIPE_SUCCESS_URL: origin + '/profile',
        STRIPE_CANCEL_URL: origin + '/store',
      });
      expect(stripeMode()).toBe(live ? 'live' : 'test');
      expect(checkoutConfigured()).toBe(true);
      config.STRIPE_CANCEL_URL = origin + '.invalid/store';
      expect(checkoutConfigured()).toBe(false);
      config.STRIPE_CANCEL_URL = origin + '/store';
      config.STRIPE_WEBHOOK_SECRET = undefined;
      expect(checkoutConfigured()).toBe(false);
      config.STRIPE_WEBHOOK_SECRET = 'whsec_fixture';
      config.STRIPE_SECRET_KEY = live ? 'sk_test_fixture' : 'sk_live_fixture';
      expect(stripeMode()).toBeNull();
      expect(checkoutConfigured()).toBe(false);
      config.STRIPE_SECRET_KEY = live ? 'rk_live_fixture' : 'rk_test_fixture';
      expect(stripeMode()).toBe(live ? 'live' : 'test');
      config.STRIPE_SECRET_KEY = live ? 'rk_test_fixture' : 'rk_live_fixture';
      expect(stripeMode()).toBeNull();
      config.STRIPE_SECRET_KEY = live ? 'pk_live_fixture' : 'pk_test_fixture';
      expect(stripeMode()).toBeNull();
    } finally {
      Object.assign(config, before);
    }
  });
});
