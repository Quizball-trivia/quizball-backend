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

const flags = {
  NATIVE_IAP_ENABLED: true,
  SEASON3_PLAY_ENABLED: true,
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
    await sql`INSERT INTO users(id,nickname,coins) VALUES (${owner},'MobileTest',0)`;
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
  // A Premium subscription intent left from the removed sandbox: no product, bound to a subscription SKU.
  const leftoverSubscription = async (event: ReturnType<typeof notice>, reference: string | null = event.reference) =>
    (
      await sql`INSERT INTO native_store_intents
    (user_id,sandbox,platform,sku,slug,reference) VALUES
    (${owner},true,${event.platform},'monthly','premium_month',${reference}) RETURNING id`
    )[0].id;
  it('ignores a leftover Premium subscription notice without contacting the store', async () => {
    const event = notice('android', 'voided');
    await leftoverSubscription(event);
    await reconcileNative(event);
    expect(fakeFetch).not.toHaveBeenCalled();
    expect(await coins()).toBe(0);
  });
  it('refuses to verify a leftover Premium subscription intent', async () => {
    const event = notice('android', 'voided');
    const id = await leftoverSubscription(event, null);
    await expect(verifyNativePurchase(owner, 'android', 'monthly', event.proof)).rejects.toMatchObject({ statusCode: 404 });
    expect(fakeFetch).not.toHaveBeenCalled();
    expect((await sql`SELECT reference FROM native_store_intents WHERE id=${id}`)[0].reference).toBeNull();
  });
  it('ignores an unbound proof without contacting the store or fulfilling anything', async () => {
    await reconcileNative(notice('android', 'voided'));
    expect(fakeFetch).not.toHaveBeenCalled();
    expect(await coins()).toBe(0);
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
        expect(await coins()).toBe(10_000);
      }
    },
  );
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
      expect(await coins()).toBe(10_000);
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
        expect(await coins()).toBe(10_000);
      }
    },
  );
});
