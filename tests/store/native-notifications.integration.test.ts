import '../setup.js';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { beforeAll, afterAll, afterEach, describe, it, expect, vi } from 'vitest';
import { generateKeyPair, exportPKCS8 } from 'jose';

const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({
  get sql() {
    return db.sql;
  },
}));
const url = process.env.REAL_MONEY_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url))
  throw Error('Isolated local test database required');
const sql = (db.sql = postgres(url ?? 'postgresql://skipped@127.0.0.1:1/skipped', { max: 5 }));
const { config } = await import('../../src/core/config.js');
vi.mock('../../src/http/middleware/auth.js', () => ({ authMiddleware: vi.fn() }));
const { nativeCatalog, verifyNativePurchase } = await import('../../src/modules/store/native-billing.js');
const { reconcileNative } = await import('../../src/modules/store/native-notifications.js');
const { accountId, playReference, bundle } = await import('../../src/modules/store/native-receipts.js');
const { nativeQuote, deliverNativeIntent } = await import('../../src/modules/store/real-money.service.js');
const { rankedAdmission } = await import('../../src/modules/store/ranked-entry.js');
const { membership, lockPremiumCheckout } = await import('../../src/modules/store/premium.js');

const flags = {
  NATIVE_IAP_ENABLED: true,
  SEASON3_PLAY_ENABLED: true,
  SEASON3_TICKETS_OFF: false,
  SEASON3_ITEMS_ENABLED: true,
  REAL_MONEY_ENABLED: false,
  GOOGLE_PLAY_SERVICE_EMAIL: 'play@example.invalid',
  GOOGLE_PLAY_PRIVATE_KEY: '',
  APP_STORE_PRIVATE_KEY: '',
  APP_STORE_KEY_ID: 'fixture',
  APP_STORE_ISSUER_ID: 'fixture',
};
const prior = Object.fromEntries(Object.keys(flags).map((k) => [k, config[k as keyof typeof config]]));
const owner = randomUUID();
const coins = async () => (await sql`SELECT coins FROM users WHERE id=${owner}`)[0].coins;
const fakeFetch = vi.fn();
const jwt = (data: object) =>
  'eyJhbGciOiJFUzI1NiJ9.' + Buffer.from(JSON.stringify(data)).toString('base64url') + '.fixture';
function play(data: unknown) {
  fakeFetch
    .mockResolvedValueOnce(Response.json({ access_token: 'fixture' }))
    .mockResolvedValueOnce(Response.json(data));
}
function notice(platform: 'android' | 'ios', type: string) {
  const proof =
    platform === 'ios' ? BigInt('0x' + randomUUID().replaceAll('-', '')).toString() : randomUUID();
  return {
    platform,
    type,
    proof,
    id: randomUUID(),
    reference: platform === 'ios' ? proof : playReference(proof),
  };
}
describe.skipIf(!url)('Reconcile existing native purchases while sales are closed', () => {
  beforeAll(async () => {
    flags.GOOGLE_PLAY_PRIVATE_KEY = await exportPKCS8(
      (await generateKeyPair('RS256', { extractable: true })).privateKey,
    );
    flags.APP_STORE_PRIVATE_KEY = await exportPKCS8(
      (await generateKeyPair('ES256', { extractable: true })).privateKey,
    );
    Object.assign(config, flags);
    vi.stubGlobal('fetch', fakeFetch);
    await sql`INSERT INTO users(id,nickname,tickets,coins) VALUES (${owner},'MobileTest',0,0)`;
  });
  afterEach(async () => {
    fakeFetch.mockReset();
    await sql`DELETE FROM store_webhook_events WHERE object_id IN
    (SELECT id::text FROM native_store_intents WHERE user_id=${owner} UNION SELECT id::text FROM store_purchases WHERE user_id=${owner})`;
    await sql`DELETE FROM native_store_intents WHERE user_id=${owner}`;
    await sql`UPDATE users SET coins=0 WHERE id=${owner}`;
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    Object.assign(config, prior);
    await sql`DELETE FROM store_transaction_logs WHERE user_id=${owner}`;
    await sql`DELETE FROM users WHERE id=${owner}`;
    await sql.end();
  });
  const premium = async (event: ReturnType<typeof notice>) =>
    (
      await sql`INSERT INTO native_store_intents
    (user_id,sandbox,platform,sku,slug,reference) VALUES
    (${owner},true,${event.platform},'monthly','premium_month',${event.reference}) RETURNING id`
    )[0].id;
  it('reserves a pending plan across Stripe and native checkouts, allowing retry and expiry', async () => {
    const plan = { platform: 'ios', sku: 'monthly' };
    const reserve = (item?: typeof plan) => sql.begin((tx) => lockPremiumCheckout(tx, owner, item));
    const id = await sql.begin(async (tx) => {
      expect(await lockPremiumCheckout(tx, owner, plan)).toBeUndefined();
      const [row] = await tx.unsafe(
        `INSERT INTO native_store_intents
        (user_id,sandbox,platform,sku,slug) VALUES ($1,true,'ios','monthly','premium_month') RETURNING id`,
        [owner],
      );
      return row.id;
    });
    await expect(reserve()).rejects.toThrow('Existing subscription');
    await expect(reserve({ ...plan, platform: 'android' })).rejects.toThrow('Existing subscription');
    expect(await reserve(plan)).toBe(id);
    await sql`UPDATE native_store_intents SET created_at=now()-interval '16 minutes' WHERE id=${id}`;
    expect(await reserve()).toBeUndefined();
    await sql`INSERT INTO premium_test_subscriptions(user_id,plan) VALUES (${owner},'month')`;
    try {
      await expect(reserve(plan)).rejects.toThrow('Existing subscription');
    } finally {
      await sql`DELETE FROM premium_test_subscriptions WHERE user_id=${owner}`;
    }
  });

  const googleSub = (intent: string, state = 'ACTIVE') => ({
    subscriptionState: 'SUBSCRIPTION_STATE_' + state,
    testPurchase: {},
    externalAccountIdentifiers: {
      obfuscatedExternalAccountId: accountId(owner),
      obfuscatedExternalProfileId: intent,
    },
    lineItems: [
      {
        productId: 'monthly',
        expiryTime: new Date(Date.now() + 86400000).toISOString(),
        autoRenewingPlan: { autoRenewEnabled: state === 'ACTIVE' },
      },
    ],
  });
  it('ignores an unbound proof without contacting the store or fulfilling anything', async () => {
    await reconcileNative(notice('android', 'voided'));
    expect(fakeFetch).not.toHaveBeenCalled();
    expect(await coins()).toBe(0);
  });
  it('rechecks Play ownership, allows retries and updates zero-ticket ranked admission', async () => {
    const event = notice('android', 'subscription');
    const intent = await premium(event);
    play(googleSub(randomUUID()));
    await expect(reconcileNative(event)).rejects.toThrow();
    expect((await rankedAdmission(owner)).allowed).toBe(false);
    play(googleSub(intent));
    await reconcileNative(event);
    expect(await membership(owner)).toMatchObject({ active: true, provider: 'android', cancelAtEnd: false });
    expect(await rankedAdmission(owner)).toEqual({ allowed: true, priority: true });
    await reconcileNative(event);
    expect(fakeFetch).toHaveBeenCalledTimes(4);
    play(googleSub(intent, 'CANCELED'));
    await reconcileNative({ ...event, id: randomUUID() });
    expect(await membership(owner)).toMatchObject({ active: true, cancelAtEnd: true });
    play(googleSub(intent, 'EXPIRED'));
    await reconcileNative({ ...event, id: randomUUID() });
    expect((await rankedAdmission(owner)).allowed).toBe(false);
  });
  it('prevents an older Play response from reinstating access after a newer revocation', async () => {
    const event = notice('android', 'subscription');
    const intent = await premium(event);
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    fakeFetch
      .mockResolvedValueOnce(Response.json({ access_token: 'fixture' }))
      .mockReturnValueOnce(wait.then(() => Response.json(googleSub(intent))));
    const slow = reconcileNative(event);
    await vi.waitFor(() => expect(fakeFetch).toHaveBeenCalledTimes(2));
    play(googleSub(intent, 'ON_HOLD'));
    await reconcileNative({ ...event, id: randomUUID() });
    play(googleSub(intent, 'ON_HOLD'));
    release();
    await slow;
    expect((await rankedAdmission(owner)).allowed).toBe(false);
  });
  it('blocks competing checkout during account hold and honors paid terms with sales disabled', async () => {
    const event = notice('android', 'subscription');
    const id = await premium(event);
    play(googleSub(id, 'ON_HOLD'));
    await reconcileNative(event);
    expect((await rankedAdmission(owner)).allowed).toBe(false);
    await expect(sql.begin((tx) => lockPremiumCheckout(tx, owner))).rejects.toThrow('Existing subscription');
    Object.assign(config, { NATIVE_IAP_ENABLED: false });
    try {
      play(googleSub(id));
      await reconcileNative({ ...event, id: randomUUID() });
      expect(await membership(owner)).toMatchObject({ active: true, provider: 'android' });
      expect(await rankedAdmission(owner)).toEqual({ allowed: true, priority: true });
    } finally {
      Object.assign(config, flags);
    }
  });
  it('refuses late binding after a Stripe checkout opened', async () => {
    const event = notice('android', 'subscription');
    const id = await premium(event);
    await sql`UPDATE native_store_intents SET reference=NULL, created_at=now()-interval '16 minutes' WHERE id=${id}`;
    await sql`INSERT INTO premium_test_subscriptions(user_id,plan) VALUES (${owner},'month')`;
    try {
      play(googleSub(id));
      await expect(verifyNativePurchase(owner, 'android', 'monthly', event.proof)).rejects.toThrow(
        'Existing subscription',
      );
      expect((await sql`SELECT reference FROM native_store_intents WHERE id=${id}`)[0].reference).toBeNull();
    } finally {
      await sql`DELETE FROM premium_test_subscriptions WHERE user_id=${owner}`;
    }
  });
  it.each(['CANCELLED', 'PURCHASED'])(
    'checks a removed SKU again after binding before granting (%s)',
    async (state) => {
      const event = notice('android', 'voided');
      const id = await sql.begin(async (tx) => {
        const item = await nativeQuote(tx, owner, 's3_coins_8500', null);
        const [row] = await tx.unsafe(
          `INSERT INTO native_store_intents(user_id,sandbox,platform,sku,slug,product_id,quote)
         VALUES ($1,true,'android','removed','s3_coins_8500',$2,$3::text::jsonb) RETURNING id`,
          [owner, item.productId, JSON.stringify(item.quote)],
        );
        return row.id;
      });
      expect(await nativeCatalog(owner, 'android')).toContainEqual({
        sku: 'removed',
        slug: 's3_coins_8500',
        enabled: false,
        subscription: false,
      });
      const coin = (purchaseState: string) => ({
        obfuscatedExternalAccountId: accountId(owner),
        obfuscatedExternalProfileId: id,
        testPurchaseContext: {},
        purchaseStateContext: { purchaseState },
        productLineItem: [{ productId: 'removed' }],
      });
      play(coin('PURCHASED'));
      play(coin(state));
      const verify = () => verifyNativePurchase(owner, 'android', 'removed', event.proof);
      if (state === 'CANCELLED') {
        await expect(verify()).rejects.toThrow();
        expect(await coins()).toBe(0);
      } else {
        expect(await verify()).toMatchObject({ replayed: false, intentId: id });
        play(coin(state));
        play(coin(state));
        expect(await verify()).toMatchObject({ replayed: true });
        expect(await coins()).toBe(8500);
      }
    },
  );
  it('rechecks a stale hold returned during recovery', async () => {
    const event = notice('android', 'subscription');
    const id = await premium(event);
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    play(googleSub(id, 'ON_HOLD'));
    fakeFetch
      .mockResolvedValueOnce(Response.json({ access_token: 'fixture' }))
      .mockReturnValueOnce(wait.then(() => Response.json(googleSub(id, 'ON_HOLD'))));
    const slow = verifyNativePurchase(owner, 'android', 'monthly', event.proof);
    await vi.waitFor(() => expect(fakeFetch).toHaveBeenCalledTimes(4));
    play(googleSub(id));
    await reconcileNative(event);
    play(googleSub(id));
    release();
    expect(await slow).toMatchObject({ premium: { active: true } });
    expect((await rankedAdmission(owner)).allowed).toBe(true);
  });
  it('follows the latest Apple term through grace and revocation', async () => {
    const event = notice('ios', 'DID_RENEW');
    const intent = await premium(event);
    const original = {
      originalTransactionId: event.reference,
      transactionId: event.proof,
      appAccountToken: intent,
      bundleId: bundle,
      productId: 'monthly',
      quantity: 1,
      environment: 'Sandbox',
      inAppOwnershipType: 'PURCHASED',
      expiresDate: Date.now() - 1000,
    };
    for (const status of [4, 5]) {
      fakeFetch
        .mockResolvedValueOnce(Response.json({ signedTransactionInfo: jwt(original) }))
        .mockResolvedValueOnce(
          Response.json({
            data: [
              {
                lastTransactions: [
                  {
                    status,
                    originalTransactionId: event.reference,
                    signedTransactionInfo: jwt({
                      ...original,
                      revocationDate: status === 5 ? Date.now() : undefined,
                    }),
                    signedRenewalInfo: jwt({
                      originalTransactionId: event.reference,
                      autoRenewStatus: 1,
                      gracePeriodExpiresDate: Date.now() + 86400000,
                    }),
                  },
                ],
              },
            ],
          }),
        );
      await reconcileNative({ ...event, id: randomUUID() });
      expect((await rankedAdmission(owner)).allowed).toBe(status === 4);
    }
  });
  it.each(['ios', 'android'] as const)(
    'reverses a verified %s grant once and only restores on confirmed reversal',
    async (platform) => {
      const event = notice(platform, platform === 'ios' ? 'REFUND' : 'voided');
      const intent = await sql.begin(async (tx) => {
        const item = await nativeQuote(tx, owner, 's3_coins_8500', null);
        const [row] = await tx.unsafe(
          `INSERT INTO native_store_intents(user_id,sandbox,platform,sku,slug,product_id,quote,reference)
       VALUES ($1,true,$2,'coins','s3_coins_8500',$3,$4::text::jsonb,$5) RETURNING id`,
          [owner, platform, item.productId, JSON.stringify(item.quote), event.reference],
        );
        await deliverNativeIntent(tx, row.id, owner);
        return row.id;
      });
      expect(await coins()).toBe(8500);
      const apple = (refund: boolean) =>
        fakeFetch.mockResolvedValueOnce(
          Response.json({
            signedTransactionInfo: jwt({
              transactionId: event.proof,
              originalTransactionId: event.reference,
              bundleId: bundle,
              appAccountToken: intent,
              quantity: 1,
              environment: 'Sandbox',
              inAppOwnershipType: 'PURCHASED',
              productId: 'coins',
              revocationDate: refund ? Date.now() : undefined,
            }),
          }),
        );
      if (platform === 'ios') apple(true);
      else
        play({
          obfuscatedExternalAccountId: accountId(owner),
          obfuscatedExternalProfileId: intent,
          testPurchaseContext: {},
          purchaseStateContext: { purchaseState: 'CANCELLED' },
          productLineItem: [{ productId: 'coins' }],
        });
      await reconcileNative(event);
      await reconcileNative(event);
      expect(await coins()).toBe(0);
      const [purchase] =
        await sql`SELECT status,stripe_payment_intent FROM store_purchases WHERE id=(SELECT purchase_id FROM native_store_intents WHERE id=${intent})`;
      expect(purchase).toMatchObject({ status: 'refunded', stripe_payment_intent: null });
      if (platform === 'ios') {
        apple(false);
        await reconcileNative({ ...event, id: randomUUID(), type: 'REFUND_REVERSED' });
        expect(await coins()).toBe(8500);
      }
    },
  );
});
