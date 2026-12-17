import { createHash } from 'node:crypto';
import { decodeJwt, importPKCS8, SignJWT } from 'jose';
import { z } from 'zod';
import { config } from '../../core/config.js';
import { BadRequestError, ExternalServiceError } from '../../core/errors.js';

export const platformSchema = z.enum(['ios', 'android']);
export type Platform = z.infer<typeof platformSchema>;
export const premiumSlugs = ['premium_month', 'premium_year'] as const;
export const subscription = (slug: string) => premiumSlugs.some((key) => key === slug);
export const sandbox = config.NODE_ENV !== 'prod';
export const bundle = 'io.quizball.app';
export const androidPackage = 'io.quizball.mobile';
const text = z.string().min(1).max(255);
const mapping = z.record(
  z.string().regex(/^[a-z0-9_-]{1,120}$/),
  z
    .object({
      ios: text.optional(),
      android: text.optional(),
    })
    .strict(),
);
export function products(platform: Platform) {
  if (!config.NATIVE_IAP_ENABLED || !config.NATIVE_IAP_PRODUCTS) return [];
  if (
    platform === 'ios'
      ? !config.APP_STORE_PRIVATE_KEY || !config.APP_STORE_KEY_ID || !config.APP_STORE_ISSUER_ID
      : !config.GOOGLE_PLAY_PRIVATE_KEY || !config.GOOGLE_PLAY_SERVICE_EMAIL
  )
    return [];
  const catalog = mapping.parse(JSON.parse(config.NATIVE_IAP_PRODUCTS));
  const ids = new Set<string>();
  return Object.entries(catalog).flatMap(([slug, skus]) => {
    const sku = skus[platform];
    if (!sku) return [];
    if (ids.has(sku)) throw new Error('Duplicate native product');
    ids.add(sku);
    return [{ slug, sku, subscription: subscription(slug) }];
  });
}

export const accountId = (owner: string) =>
  createHash('sha256')
    .update('quizball:play:' + owner)
    .digest('hex');
export type VerifiedReceipt = {
  reference: string;
  intent: string;
  until?: Date;
  renewing?: boolean;
  revoked?: boolean;
  billingHold?: boolean;
};
function check(condition: unknown): asserts condition {
  if (!condition) throw new BadRequestError('Invalid store purchase');
}

const appleTx = z.object({
  transactionId: text,
  originalTransactionId: text,
  bundleId: text,
  productId: text,
  environment: text,
  appAccountToken: z.string().uuid(),
  quantity: z.literal(1),
  expiresDate: z.number().optional(),
  revocationDate: z.number().optional(),
  inAppOwnershipType: z.literal('PURCHASED'),
});
export function appleReceipt(
  tx: z.infer<typeof appleTx>,
  sku: string,
  sub: boolean,
  test: boolean,
  refresh = false,
): VerifiedReceipt {
  check(
    tx.environment === (test ? 'Sandbox' : 'Production') &&
      tx.bundleId === bundle &&
      tx.productId === sku &&
      (refresh || tx.revocationDate === undefined) &&
      sub === !!tx.expiresDate,
  );
  return {
    reference: sub ? tx.originalTransactionId : tx.transactionId,
    intent: tx.appAccountToken.toLowerCase(),
    revoked: tx.revocationDate !== undefined,
    until: tx.expiresDate ? new Date(tx.expiresDate) : undefined,
  };
}

const googleAccount = z.object({
  obfuscatedExternalAccountId: text,
  obfuscatedExternalProfileId: z.string().uuid(),
});
export const playReference = (token: string) => createHash('sha256').update(token).digest('hex');
export function googleReceipt(
  data: unknown,
  owner: string,
  sku: string,
  sub: boolean,
  test: boolean,
  token: string,
  refresh = false,
): VerifiedReceipt {
  const reference = playReference(token);
  if (sub) {
    const value = z
      .object({
        lineItems: z
          .array(
            z.object({
              productId: text,
              expiryTime: text,
              autoRenewingPlan: z.object({ autoRenewEnabled: z.boolean().optional() }).optional(),
            }),
          )
          .length(1),
        externalAccountIdentifiers: googleAccount,
        subscriptionState: text,
        testPurchase: z.object({}).optional(),
      })
      .parse(data);
    const item = value.lineItems[0];
    check(
      !!value.testPurchase === test &&
        item.productId === sku &&
        value.externalAccountIdentifiers.obfuscatedExternalAccountId === accountId(owner),
    );
    const active = [
      'SUBSCRIPTION_STATE_ACTIVE',
      'SUBSCRIPTION_STATE_CANCELED',
      'SUBSCRIPTION_STATE_IN_GRACE_PERIOD',
    ].includes(value.subscriptionState);
    check(Number.isFinite(Date.parse(item.expiryTime)));
    return {
      reference,
      intent: value.externalAccountIdentifiers.obfuscatedExternalProfileId,
      until: active ? new Date(item.expiryTime) : new Date(0),
      renewing: !!item.autoRenewingPlan?.autoRenewEnabled,
      billingHold: [
        'SUBSCRIPTION_STATE_ON_HOLD',
        'SUBSCRIPTION_STATE_PAUSED',
        'SUBSCRIPTION_STATE_PENDING',
      ].includes(value.subscriptionState),
    };
  }
  const value = googleAccount
    .extend({
      productLineItem: z
        .array(
          z.object({
            productId: text,
            productOfferDetails: z
              .object({
                quantity: z.number().int().optional(),
                refundableQuantity: z.number().int().nonnegative().optional(),
              })
              .optional(),
          }),
        )
        .length(1),
      purchaseStateContext: z.object({ purchaseState: z.enum(['PURCHASED', 'CANCELLED']) }),
      testPurchaseContext: z.object({}).optional(),
    })
    .parse(data);
  const item = value.productLineItem[0];
  const revoked =
    value.purchaseStateContext.purchaseState === 'CANCELLED' ||
    item.productOfferDetails?.refundableQuantity === 0;
  check(
    value.obfuscatedExternalAccountId === accountId(owner) &&
      !!value.testPurchaseContext === test &&
      item.productId === sku &&
      (item.productOfferDetails?.quantity ?? 1) === 1 &&
      (refresh || !revoked),
  );
  return { reference, intent: value.obfuscatedExternalProfileId, revoked };
}

async function read(url: string, init: RequestInit) {
  const response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new ExternalServiceError('Store verification unavailable');
  return response.json();
}

// The only Apple input from the device is a transaction number. Decode only
// responses fetched directly from Apple's authenticated server API over TLS.
async function apple(id: string, sku: string, sub: boolean, refresh = false) {
  check(/^\d{1,40}$/.test(id));
  const key = await importPKCS8(config.APP_STORE_PRIVATE_KEY!.replace(/\\n/g, '\n'), 'ES256');
  const jwt = await new SignJWT({ bid: bundle })
    .setProtectedHeader({ alg: 'ES256', kid: config.APP_STORE_KEY_ID!, typ: 'JWT' })
    .setIssuer(config.APP_STORE_ISSUER_ID!)
    .setAudience('appstoreconnect-v1')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(key);
  const host = sandbox ? 'api.storekit-sandbox.apple.com' : 'api.storekit.apple.com';
  const headers = { Authorization: 'Bearer ' + jwt };
  const result = await read('https://' + host + '/inApps/v1/transactions/' + id, { headers });
  const tx = appleTx.parse(
    decodeJwt(z.object({ signedTransactionInfo: z.string() }).parse(result).signedTransactionInfo),
  );
  check(tx.transactionId === id);
  const original = appleReceipt(tx, sku, sub, sandbox, refresh);
  if (!sub) return original;
  const status = await read(
    'https://' + host + '/inApps/v1/subscriptions/' + encodeURIComponent(original.reference),
    { headers },
  );
  const groups = z
    .array(
      z.object({
        lastTransactions: z.array(
          z.object({
            originalTransactionId: text,
            status: z.number(),
            signedTransactionInfo: z.string(),
            signedRenewalInfo: z.string(),
          }),
        ),
      }),
    )
    .parse(z.object({ data: z.array(z.unknown()) }).parse(status).data);
  const latest = groups
    .flatMap((g) => g.lastTransactions)
    .find((row) => row.originalTransactionId === original.reference);
  check(latest);
  const current = appleReceipt(
    appleTx.parse(decodeJwt(latest.signedTransactionInfo)),
    sku,
    true,
    sandbox,
    refresh,
  );
  const renewal = decodeJwt(latest.signedRenewalInfo);
  check(
    current.reference === original.reference &&
      current.intent === original.intent &&
      renewal.originalTransactionId === original.reference,
  );
  if (current.revoked) current.until = new Date(0);
  else if (latest.status === 4 && typeof renewal.gracePeriodExpiresDate === 'number')
    current.until = new Date(renewal.gracePeriodExpiresDate);
  else if (latest.status !== 1) current.until = new Date(0);
  return {
    ...current,
    renewing: renewal.autoRenewStatus === 1,
    billingHold: latest.status === 3 && !current.revoked,
  };
}

async function google(token: string, owner: string, sku: string, sub: boolean, refresh = false) {
  const key = await importPKCS8(config.GOOGLE_PLAY_PRIVATE_KEY!.replace(/\\n/g, '\n'), 'RS256');
  const url = 'https://oauth2.googleapis.com/token';
  const assertion = await new SignJWT({ scope: 'https://www.googleapis.com/auth/androidpublisher' })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
    .setIssuer(config.GOOGLE_PLAY_SERVICE_EMAIL!)
    .setAudience(url)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(key);
  const auth = await read(url, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
  });
  const path = sub ? 'subscriptionsv2/tokens/' : 'productsv2/tokens/';
  const value = await read(
    'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/' +
      androidPackage +
      '/purchases/' +
      path +
      encodeURIComponent(token),
    {
      headers: {
        Authorization: 'Bearer ' + z.object({ access_token: z.string().min(1) }).parse(auth).access_token,
      },
    },
  );
  return googleReceipt(value, owner, sku, sub, sandbox, token, refresh);
}

// Refresh is only for previously bound transactions. Removed SKUs must still
// receive renewals and refunds, even when no longer offered for purchase.
export async function readStorePurchase(
  platform: Platform,
  proof: string,
  owner: string,
  sku: string,
  sub: boolean,
  refresh: boolean,
): Promise<VerifiedReceipt> {
  try {
    return platform === 'ios'
      ? await apple(proof, sku, sub, refresh)
      : await google(proof, owner, sku, sub, refresh);
  } catch (error) {
    // Never log a provider URL, receipt, OAuth assertion or credential.
    if (error instanceof BadRequestError || error instanceof z.ZodError)
      throw new BadRequestError('Unverified purchase');
    throw new ExternalServiceError('Store verification unavailable');
  }
}
