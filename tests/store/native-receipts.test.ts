import { describe, it, expect } from 'vitest';
import { appleReceipt, googleReceipt, accountId } from '../../src/modules/store/native-receipts.js';

const intent = 'c4dde60b-f252-4c83-8fdf-b492b07aa9fa';
const item = 'coins';
const buyer = 'test-owner';
const apple = {
  originalTransactionId: '101',
  transactionId: '103',
  bundleId: 'io.quizball.app',
  productId: item,
  appAccountToken: intent,
  quantity: 1 as const,
  inAppOwnershipType: 'PURCHASED' as const,
  environment: 'Sandbox',
};
const account = { obfuscatedExternalAccountId: accountId(buyer), obfuscatedExternalProfileId: intent };
const google = {
  ...account,
  productLineItem: [{ productId: item, productOfferDetails: { quantity: 1 } }],
  purchaseStateContext: { purchaseState: 'PURCHASED' },
  testPurchaseContext: {},
};
describe('store transaction validation', () => {
  it('keys a one-time Apple purchase by transaction and renewal by original subscription', () => {
    expect(appleReceipt(apple, item, false, true)).toMatchObject({ intent, reference: '103' });
    expect(appleReceipt({ ...apple, expiresDate: 2100000000000 }, item, true, true)).toMatchObject({
      intent,
      reference: '101',
      until: new Date(2100000000000),
    });
  });
  it.each([
    { bundleId: 'other' },
    { productId: 'other' },
    { environment: 'Production' },
    { revocationDate: 1 },
    { expiresDate: 1 },
  ])('rejects an unrelated or revoked Apple purchase %o', (patch) => {
    expect(() => appleReceipt({ ...apple, ...patch }, item, false, true)).toThrow();
  });
  it('uses a stable digest for Google replay detection and binds to the initiating profile', () => {
    const verify = () => googleReceipt(google, buyer, item, false, true, 'sample');
    const result = verify();
    expect(result.intent).toBe(intent);
    expect(result.reference).toMatch(/^[a-f0-9]{64}$/);
    expect(verify()).toEqual(result);
    expect(() => googleReceipt(google, 'second-account', item, false, true, 'sample')).toThrow();
    expect(() => googleReceipt(google, buyer, item, false, false, 'sample')).toThrow();
  });
  it.each([
    { purchaseStateContext: { purchaseState: 'PENDING' } },
    { productLineItem: [{ productId: item, productOfferDetails: { refundableQuantity: 0 } }] },
    { productLineItem: [{ productId: 'other' }] },
    { productLineItem: [{ productId: item, productOfferDetails: { quantity: 2 } }] },
  ])('refuses invalid Google orders %o', (patch) => {
    expect(() => googleReceipt({ ...google, ...patch }, buyer, item, false, true, 'sample')).toThrow();
  });
  it('keeps a cancelled Google term until expiry and removes on-hold access', () => {
    const expiryTime = '2030-04-30T00:00:00.000Z';
    const resolve = (state: string) =>
      googleReceipt(
        {
          lineItems: [{ productId: 'monthly', expiryTime }],
          externalAccountIdentifiers: account,
          testPurchase: {},
          subscriptionState: 'SUBSCRIPTION_STATE_' + state,
        },
        buyer,
        'monthly',
        true,
        true,
        'sample',
      );
    expect(resolve('CANCELED')).toMatchObject({ intent, until: new Date(expiryTime), renewing: false });
    expect(resolve('ON_HOLD').until?.getTime()).toEqual(0);
  });
});

describe('server-only refund verification', () => {
  it('reads revocation without granting a cancelled order on a device replay', () => {
    const cancelled = { ...google, purchaseStateContext: { purchaseState: 'CANCELLED' } };
    expect(() => googleReceipt(cancelled, buyer, item, false, true, 'proof')).toThrow();
    expect(googleReceipt(cancelled, buyer, item, false, true, 'proof', true).revoked).toBe(true);
    expect(() => googleReceipt(cancelled, 'other-buyer', item, false, true, 'proof', true)).toThrow();
    expect(appleReceipt({ ...apple, revocationDate: 1 }, item, false, true, true).revoked).toBe(true);
    expect(() => appleReceipt({ ...apple, revocationDate: 1 }, 'other', false, true, true)).toThrow();
  });
});
