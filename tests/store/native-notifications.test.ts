import '../setup.js';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeAll, describe, it, expect, vi } from 'vitest';
import { config } from '../../src/core/config.js';
import { remoteKeys } from '../../src/core/remote-keys.js';
import { nativeNotifications, playNotice } from '../../src/modules/store/native-notifications.js';
import { playReference } from '../../src/modules/store/native-receipts.js';

const app = express().use(express.json()).use(nativeNotifications);
const push = {
  GOOGLE_PLAY_PUSH_AUDIENCE: 'https://example.invalid/store/android',
  GOOGLE_PLAY_PUSH_SUBSCRIPTION: 'projects/fixture/subscriptions/quizball',
  GOOGLE_PLAY_PUSH_EMAIL: 'test@example.invalid',
  APP_STORE_ROOT_CERTS_BASE64: 'ZmFrZQ==',
};
const prior = Object.fromEntries(Object.keys(push).map((key) => [key, config[key as keyof typeof config]]));
const { privateKey, publicKey } = await generateKeyPair('RS256');
const keys = createLocalJWKSet({ keys: [await exportJWK(publicKey)] });
const sample = { voidedPurchaseNotification: { purchaseToken: 'test-once' } };
function envelope(event: unknown = sample, packageName = 'io.quizball.mobile') {
  return {
    subscription: push.GOOGLE_PLAY_PUSH_SUBSCRIPTION,
    message: {
      messageId: '1',
      data: Buffer.from(JSON.stringify({ packageName, ...(event as object) })).toString('base64'),
    },
  };
}
async function sign(patch: Record<string, unknown> = {}) {
  return (
    'Bearer ' +
    (await new SignJWT({
      email: push.GOOGLE_PLAY_PUSH_EMAIL,
      email_verified: true,
      iss: 'https://accounts.google.com',
      aud: push.GOOGLE_PLAY_PUSH_AUDIENCE,
      exp: Math.floor(Date.now() / 1000) + 180,
      ...patch,
    })
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuedAt()
      .sign(privateKey))
  );
}
describe('Native provider notifications', () => {
  beforeAll(() => {
    Object.assign(config, push);
  });
  afterAll(() => {
    Object.assign(config, prior);
  });
  it('refuses forged App Store envelopes and unsigned Play callbacks', async () => {
    await request(app).post('/ios').send({ signedPayload: 'eyJhbGciOiJub25lIn0.e30.' }).expect(401);
    await request(app).post('/android').send(envelope()).expect(401);
  });
  it.each([
    { iss: 'https://example.invalid' },
    { email_verified: false },
    { email: 'wrong@example.invalid' },
    { aud: 'elsewhere' },
    { exp: 1 },
  ])('checks caller %o', async (patch) => {
    await expect(playNotice(envelope(), await sign(patch), keys)).rejects.toThrow();
  });
  it('checks subscription resource, package, signature and event shape', async () => {
    const jwt = await sign();
    await expect(playNotice(envelope(), jwt + '.', keys)).rejects.toThrow();
    for (const body of [
      { ...envelope(), subscription: 'wrong' },
      envelope(sample, 'wrong'),
      envelope({ ...sample, testNotification: {} }),
      envelope({}),
    ]) {
      await expect(playNotice(body, jwt, keys)).rejects.toThrow();
    }
  });
  it('handles void and cancel notices and ignores test, new order and leftover subscription events', async () => {
    const jwt = await sign();
    for (const event of [
      sample,
      { oneTimeProductNotification: { purchaseToken: 'test-once', notificationType: 2 } },
    ]) {
      expect(await playNotice(envelope(event), jwt, keys)).toMatchObject({
        platform: 'android',
        id: '1',
        reference: playReference('test-once'),
      });
    }
    for (const event of [
      { testNotification: {} },
      { oneTimeProductNotification: { purchaseToken: 'test-once', notificationType: 1 } },
      { subscriptionNotification: { purchaseToken: 'test-once' } },
    ]) {
      expect(await playNotice(envelope(event), jwt, keys)).toBeNull();
    }
  });
  it('refuses a notice when the key download stalls, then accepts the resend', async () => {
    const key = { ...(await exportJWK(publicKey)), alg: 'RS256', use: 'sig' };
    let downloads = 0;
    let closed = false;
    const server = createServer((_req, res) => {
      if (++downloads > 1) return res.end(JSON.stringify({ keys: [key] }));
      res.on('close', () => {
        closed = true;
      });
      res.writeHead(200, { 'content-length': '900' }).write('{"keys":[');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const remote = remoteKeys(`http://127.0.0.1:${(server.address() as AddressInfo).port}/certs`);
      const jwt = await sign();
      await expect(playNotice(envelope(), jwt, remote)).rejects.toThrow('Timed out');
      await vi.waitFor(() => expect(closed).toBe(true));
      expect(await playNotice(envelope(), jwt, remote)).toMatchObject({ platform: 'android', id: '1' });
      expect(downloads).toBe(2);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }, 15_000);
});
