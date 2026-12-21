import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setImmediate as tick } from 'node:timers/promises';
import { AuthenticationError } from '../../src/core/errors.js';
import { JwksShadow } from '../../src/modules/auth/jwks-shadow.js';

const { info, verify } = vi.hoisted(() => ({ info: vi.fn(), verify: vi.fn() }));
vi.mock('../../src/core/logger.js', () => ({ logger: { info, warn: vi.fn(), error: vi.fn() } }));
vi.mock('jose', () => ({ createRemoteJWKSet: () => () => undefined, jwtVerify: verify }));
vi.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
const start = '2026-12-21T14:00:00Z';
const identity = { provider: 'supabase', subject: 'private-id', claims: {} };
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date(start));
  vi.stubEnv('SUPABASE_JWKS_SHADOW_START', start);
  vi.stubEnv('SUPABASE_JWKS_URL', undefined);
});
afterEach(() => {
  vi.advanceTimersByTime(86_400_000);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it('leaves live decisions untouched even if shadow hangs, rejects or disagrees', async () => {
  const { SupabaseAuthProvider } = await import('../../src/modules/auth/supabase-auth-provider.js');
  const provider = new SupabaseAuthProvider();
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ id: identity.subject }))
    .mockResolvedValueOnce(new Response('', { status: 403 }))
    .mockResolvedValueOnce(Response.json({ id: identity.subject }));
  vi.stubGlobal('fetch', fetchMock);
  let finish!: (result: unknown) => void;
  verify.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ payload: { sub: identity.subject } })
    .mockRejectedValueOnce(new Error('network offline'));
  await Promise.all([provider.verifyToken('private-token'), provider.verifyToken('private-token')])
    .then(users => expect(users.map(u => u.subject)).toEqual([identity.subject, identity.subject]));
  await tick();
  expect(verify).toHaveBeenCalledTimes(1);
  finish(Promise.reject(Object.assign(new Error(), { code: 'ERR_JWT_EXPIRED' })));
  await expect(provider.verifyToken('denied')).rejects.toMatchObject({ statusCode: 401 });
  await expect(provider.verifyToken('allowed')).resolves.toMatchObject({ subject: identity.subject });
  await tick();
  await tick();
  vi.advanceTimersByTime(60_000);
  expect(info.mock.calls.at(-1)?.[0].counts).toMatchObject({
    attempts: 3, valid_invalid: 1, invalid_valid: 1, valid_unavailable: 1,
  });
  expect(JSON.stringify(info.mock.calls)).not.toContain('private-');
});

it('compares identities, distinguishes outages, bounds work and stops at 24 hours', async () => {
  const shadow = new JwksShadow();
  const valid = vi.fn(async () => identity);
  shadow.observe(Promise.resolve({ ...identity, subject: 'other' }), valid);
  shadow.observe(Promise.reject(new Error()), valid);
  shadow.observe(Promise.reject(new AuthenticationError()), async () => { throw new AuthenticationError(); });
  for (let i = 0; i < 30; i++) shadow.observe(Promise.resolve(identity), valid);
  await tick();
  vi.advanceTimersByTime(60_000);
  expect(info.mock.calls.at(-1)?.[0].counts).toMatchObject({
    attempts: 33, valid_valid: 30, subjectMismatch: 1, unavailable_valid: 1, invalid_invalid: 1, skipped: 1,
  });
  vi.setSystemTime(Date.parse(start) + 86_400_000);
  shadow.observe(Promise.resolve(identity), valid);
  await tick();
  expect(valid).toHaveBeenCalledTimes(31);
});
