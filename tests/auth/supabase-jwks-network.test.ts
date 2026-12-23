import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it('preserves sessions on a reset, recovers, and verifies cached keys without publishing OAuth names', async () => {
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const key = { ...await exportJWK(publicKey), kid: 'qa', alg: 'ES256', use: 'sig' };
  let requests = 0;
  const server = createServer((req, res) => {
    if (++requests === 1) return req.socket.destroy();
    res.end(JSON.stringify({ keys: [key] }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const issuer = 'https://test.supabase.co/auth/v1';
    vi.stubEnv('SUPABASE_JWKS_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}/jwks`);
    vi.stubEnv('SUPABASE_JWT_ISSUER', issuer);
    vi.stubEnv('SUPABASE_JWT_AUDIENCE', 'authenticated');
    const { SupabaseAuthProvider } = await import('../../src/modules/auth/supabase-auth-provider.js');
    const provider = new SupabaseAuthProvider();
    const sign = (iss = issuer, aud = 'authenticated', exp: string | number = '5m') =>
      new SignJWT({ sub: 'qa', user_metadata: { full_name: 'Private Name' } })
        .setIssuer(iss).setAudience(aud).setExpirationTime(exp)
        .setProtectedHeader({ alg: 'ES256', kid: key.kid }).sign(privateKey);
    const valid = await sign();
    await expect(provider.verifyToken(valid)).rejects.toMatchObject({ statusCode: 503 });
    const identity = await provider.verifyToken(valid);
    expect(identity.name).toBeUndefined();
    expect(identity.subject).toBe('qa');
    const phone = '+995577123456';
    const confirmed = '2026-01-01T12:00:00.000Z';
    const signedPhone = await new SignJWT({ sub: 'qa', phone, phone_confirmed_at: '2020-01-01T00:00:00Z' })
      .setIssuer(issuer).setAudience('authenticated').setExpirationTime('5m')
      .setProtectedHeader({ alg: 'ES256', kid: key.kid }).sign(privateKey);
    const lookup = vi.fn();
    vi.stubGlobal('fetch', lookup);
    const candidate = await provider.verifyToken(signedPhone);
    expect(candidate.phoneVerifiedAt).toBeNull();
    expect(lookup).not.toHaveBeenCalled();
    expect(JSON.stringify(candidate)).not.toContain(signedPhone);
    for (const [id, number, at, expected] of [
      ['other', phone, confirmed, null], ['qa', '+995577000000', confirmed, null],
      ['qa', phone, null, null], ['qa', phone, confirmed, confirmed],
    ]) {
      lookup.mockResolvedValueOnce(Response.json({ id, phone: number, phone_confirmed_at: at }));
      await expect(candidate.resolvePhoneConfirmation!()).resolves.toBe(expected);
    }
    const refreshed = await sign();
    server.close();
    await expect(provider.verifyToken(refreshed)).resolves.toMatchObject({ subject: 'qa' });
    const other = await generateKeyPair('ES256');
    const wrongSignature = await new SignJWT({ sub: 'qa' })
      .setIssuer(issuer).setAudience('authenticated').setExpirationTime('5m')
      .setProtectedHeader({ alg: 'ES256', kid: key.kid }).sign(other.privateKey);
    await expect(provider.verifyToken(wrongSignature)).rejects.toMatchObject({ statusCode: 401 });
    await expect(provider.verifyToken(valid)).resolves.toMatchObject({ subject: 'qa' });
    for (const token of [await sign('wrong'), await sign(issuer, 'wrong'), await sign(issuer, 'authenticated', 1), 'malformed']) {
      await expect(provider.verifyToken(token)).rejects.toMatchObject({ statusCode: 401 });
    }
    expect(requests).toBe(2);
  } finally {
    if (server.listening) server.close();
  }
});

it('gives up on a stalled key download, closes it, and downloads the keys again', async () => {
  vi.resetModules();
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const key = { ...await exportJWK(publicKey), kid: 'qa', alg: 'ES256', use: 'sig' };
  let requests = 0;
  let closed = false;
  const server = createServer((_req, res) => {
    if (++requests > 1) return res.end(JSON.stringify({ keys: [key] }));
    res.on('close', () => { closed = true; });
    res.writeHead(200, { 'content-length': '500' }).write('{"keys":[');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const issuer = 'https://test.supabase.co/auth/v1';
    vi.stubEnv('SUPABASE_JWKS_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}/jwks`);
    vi.stubEnv('SUPABASE_JWT_ISSUER', issuer);
    vi.stubEnv('SUPABASE_JWT_AUDIENCE', 'authenticated');
    const { SupabaseAuthProvider } = await import('../../src/modules/auth/supabase-auth-provider.js');
    const provider = new SupabaseAuthProvider();
    const token = await new SignJWT({ sub: 'qa' }).setIssuer(issuer).setAudience('authenticated').setExpirationTime('5m')
      .setProtectedHeader({ alg: 'ES256', kid: key.kid }).sign(privateKey);
    const outcomes = await Promise.allSettled([provider.verifyToken(token), provider.verifyToken(token)]);
    for (const outcome of outcomes) expect(outcome).toMatchObject({ status: 'rejected', reason: { statusCode: 503 } });
    expect(requests).toBe(1);
    await vi.waitFor(() => expect(closed).toBe(true));
    await expect(provider.verifyToken(token)).resolves.toMatchObject({ subject: 'qa' });
    expect(requests).toBe(2);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}, 15_000);
