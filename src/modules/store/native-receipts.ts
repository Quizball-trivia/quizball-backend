import { createHash } from 'node:crypto';
import { decodeJwt, importPKCS8, SignJWT } from 'jose';
import { z } from 'zod';
import { config } from '../../core/config.js';
import { BadRequestError, ExternalServiceError } from '../../core/errors.js';

export const platformSchema = z.enum(['ios', 'android']);
export type Platform = z.infer<typeof platformSchema>;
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
    // Premium was removed; its SKUs may still sit in an old NATIVE_IAP_PRODUCTS value.
    if (!sku || slug.startsWith('premium_')) return [];
    if (ids.has(sku)) throw new Error('Duplicate native product');
    ids.add(sku);
    return [{ slug, sku }];
  });
}

export const accountId = (owner: string) =>
  createHash('sha256')
    .update('quizball:play:' + owner)
    .digest('hex');
export type VerifiedReceipt = {
  reference: string;
  intent: string;
  revoked?: boolean;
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
  test: boolean,
  refresh = false,
): VerifiedReceipt {
  check(
    tx.environment === (test ? 'Sandbox' : 'Production') &&
      tx.bundleId === bundle &&
      tx.productId === sku &&
      (refresh || tx.revocationDate === undefined) &&
      !tx.expiresDate,
  );
  return {
    reference: tx.transactionId,
    intent: tx.appAccountToken.toLowerCase(),
    revoked: tx.revocationDate !== undefined,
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
  test: boolean,
  token: string,
  refresh = false,
): VerifiedReceipt {
  const reference = playReference(token);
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
async function apple(id: string, sku: string, refresh = false) {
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
  return appleReceipt(tx, sku, sandbox, refresh);
}

async function google(token: string, owner: string, sku: string, refresh = false) {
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
  const value = await read(
    'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/' +
      androidPackage +
      '/purchases/productsv2/tokens/' +
      encodeURIComponent(token),
    {
      headers: {
        Authorization: 'Bearer ' + z.object({ access_token: z.string().min(1) }).parse(auth).access_token,
      },
    },
  );
  return googleReceipt(value, owner, sku, sandbox, token, refresh);
}

// Refresh is only for previously bound transactions. Removed SKUs must still
// receive refunds, even when no longer offered for purchase.
export async function readStorePurchase(
  platform: Platform,
  proof: string,
  owner: string,
  sku: string,
  refresh: boolean,
): Promise<VerifiedReceipt> {
  try {
    return platform === 'ios'
      ? await apple(proof, sku, refresh)
      : await google(proof, owner, sku, refresh);
  } catch (error) {
    // Never log a provider URL, receipt, OAuth assertion or credential.
    if (error instanceof BadRequestError || error instanceof z.ZodError)
      throw new BadRequestError('Unverified purchase');
    throw new ExternalServiceError('Store verification unavailable');
  }
}
