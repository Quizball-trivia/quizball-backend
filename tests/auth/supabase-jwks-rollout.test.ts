import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { eligible, JwksRollout, rollout, rolloutKey } from '../../src/modules/auth/jwks-rollout.js';

const active = vi.hoisted(() => vi.fn());
vi.mock('../../src/core/logger.js', () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/modules/auth/jwks-session.js', () => ({ sessionActive: active }));
vi.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
const client = (percent: number, issuedAt = Date.now()) => ({
  isReady: true, get: async () => JSON.stringify({ percent, issuedAt, expiresAt: issuedAt + 60_000 }),
});
beforeEach(() => vi.stubEnv('SUPABASE_JWKS_SHADOW_START', undefined));
afterEach(async () => {
  await rollout.refresh(null, 'test');
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('defaults off, isolates environments and ignores broken, stale, expired and shadow-window plans', async () => {
  vi.useFakeTimers();
  const control = new JwksRollout();
  expect(control.percent).toBe(0);
  expect(rolloutKey('staging', 'https://example.com')).not.toBe(rolloutKey('prod', 'https://example.com'));
  for (const bad of [client(52), client(100, Date.now() - 61000),
    { isReady: true, get: async () => 'bad' }, { isReady: true, get: async () => { throw Error(); } }]) {
    await control.refresh(bad, 'test');
    expect(control.percent).toBe(0);
  }
  vi.stubEnv('SUPABASE_JWKS_SHADOW_START', new Date().toISOString());
  await control.refresh(client(5), 'test');
  expect(control.percent).toBe(0);
  vi.stubEnv('SUPABASE_JWKS_SHADOW_START', undefined);
  await control.refresh(client(5), 'test');
  expect(control.percent).toBe(5);
  vi.advanceTimersByTime(15001);
  expect(control.percent).toBe(0);
  await control.refresh(client(25), 'test');
  await control.refresh(null, 'test');
  expect(control.percent).toBe(0);
});

it('keeps refreshed tokens in the same nested account cohorts', () => {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const token = (sub: string, n: number) => encode({ alg: 'ES256' }) + '.' + encode({ sub, n }) + '.AA';
  const seen = [0, 0, 0, 0, 0];
  for (let i = 0; i < 1000; i++) {
    const decisions = [0, 5, 25, 50, 100].map((p, j) => {
      const included = eligible(token(String(i), 1), p);
      if (included) seen[j]++;
      expect(eligible(token(String(i), 2), p)).toBe(included);
      return Number(included);
    });
    expect(decisions).toEqual([...decisions].sort());
  }
  expect(seen[0]).toBe(0);
  expect(seen[4]).toBe(1000);
  for (const [i, target] of [50, 250, 500].entries()) expect(Math.abs(seen[i + 1] - target)).toBeLessThan(45);
  expect(eligible('invalid', 100)).toBe(false);
});

it('verifies ES256, rejects revoked sessions, keeps HS256 on Supabase and rolls back without restart', async () => {
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const key = { ...await exportJWK(publicKey), kid: 'qa', alg: 'ES256', use: 'sig' };
  const server = createServer((_req, res) => res.end(JSON.stringify({ keys: [key] })));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const issuer = base + '/auth/v1';
  vi.stubEnv('SUPABASE_URL', base);
  vi.stubEnv('SUPABASE_JWKS_URL', undefined);
  vi.stubEnv('SUPABASE_JWT_ISSUER', issuer);
  vi.stubEnv('SUPABASE_JWT_AUDIENCE', 'authenticated');
  const lookup = vi.fn(async () => Response.json({ id: 'qa' }));
  vi.stubGlobal('fetch', lookup);
  try {
    const { SupabaseAuthProvider } = await import('../../src/modules/auth/supabase-auth-provider.js');
    const provider = new SupabaseAuthProvider();
    const sign = (id: string) => new SignJWT({ sub: 'qa', session_id: id })
      .setIssuer(issuer).setAudience('authenticated').setExpirationTime('5m')
      .setProtectedHeader({ alg: 'ES256', kid: key.kid }).sign(privateKey);
    await provider.verifyToken(await sign('off'));
    expect(lookup).toHaveBeenCalledTimes(1);
    await rollout.refresh(client(100), 'test');
    active.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(provider.verifyToken(await sign('live'))).resolves.toMatchObject({ subject: 'qa' });
    expect(active).toHaveBeenCalledWith('qa', 'live');
    await expect(provider.verifyToken(await sign('revoked'))).rejects.toMatchObject({ statusCode: 401 });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(rollout.percent).toBe(100);
    await provider.verifyToken('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJxYSJ9.AA');
    expect(lookup).toHaveBeenCalledTimes(2);
    await rollout.refresh(null, 'test');
    await provider.verifyToken(await sign('back'));
    expect(lookup).toHaveBeenCalledTimes(3);
    await rollout.refresh(client(5), 'test');
    await rollout.refresh(client(100), 'test');
    active.mockRejectedValueOnce(new Error('offline'));
    await provider.verifyToken(await sign('fallback'));
    expect(lookup).toHaveBeenCalledTimes(4);
    expect(rollout.percent).toBe(0);
  } finally { server.close(); }
});

it.each([
  ['key download stalls', 1, 0], ['session check stalls', 1, 0], ['server freezes after the answer arrived', 0, 100],
  ['server freezes and no answer comes', 1, 0],
])('handles it when the %s: %s fallback, rollout at %s%%', async (part, fallbacks, percent) => {
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const key = { ...await exportJWK(publicKey), kid: 'qa', alg: 'ES256', use: 'sig' };
  const server = createServer((_req, res) => {
    if (part === 'key download stalls') res.writeHead(200, { 'content-length': '500' }).write('{"keys":[');
    else res.end(JSON.stringify({ keys: [key] }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.resetModules();
  vi.stubEnv('SUPABASE_URL', base);
  vi.stubEnv('SUPABASE_JWKS_URL', undefined);
  vi.stubEnv('SUPABASE_JWT_ISSUER', base + '/auth/v1');
  vi.stubEnv('SUPABASE_JWT_AUDIENCE', 'authenticated');
  const lookup = vi.fn(async () => Response.json({ id: 'qa' }));
  vi.stubGlobal('fetch', lookup);
  active.mockReset().mockImplementation(async () => {
    if (part === 'session check stalls') return new Promise(() => {});
    const answer = stat('.');
    const until = performance.now() + 2_700;
    while (performance.now() < until);
    await answer;
    return fallbacks ? new Promise(() => {}) : true;
  });
  try {
    const { SupabaseAuthProvider } = await import('../../src/modules/auth/supabase-auth-provider.js');
    const { rollout: current } = await import('../../src/modules/auth/jwks-rollout.js');
    const issuedAt = Date.now();
    await current.refresh(client(100, issuedAt), 'test');
    const token = await new SignJWT({ sub: 'qa', session_id: 'live' })
      .setIssuer(base + '/auth/v1').setAudience('authenticated').setExpirationTime('5m')
      .setProtectedHeader({ alg: 'ES256', kid: key.kid }).sign(privateKey);
    await expect(new SupabaseAuthProvider().verifyToken(token)).resolves.toMatchObject({ subject: 'qa' });
    expect(lookup).toHaveBeenCalledTimes(fallbacks);
    await current.refresh(client(100, issuedAt), 'test');
    expect(current.percent).toBe(percent);
    await current.refresh(null, 'test');
  } finally {
    active.mockReset();
    server.closeAllConnections();
    server.close();
  }
}, 15_000);

it('suspends only the failing revision and ignores late failures from old requests', async () => {
  const control = new JwksRollout();
  const now = Date.now();
  await control.refresh(client(5, now - 2), 'test');
  const old = control.revision;
  await control.refresh(client(25, now - 1), 'test');
  control.suspend(old);
  expect(control.percent).toBe(25);
  control.suspend(control.revision);
  await control.refresh(client(25, now - 1), 'test');
  expect(control.percent).toBe(0);
  await control.refresh(client(5, now), 'test');
  expect(control.percent).toBe(5);
});
