import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function makeToken(expSeconds: number): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ exp: expSeconds })).toString('base64url');
  return `${header}.${payload}.signature`;
}

function userResponse(id = 'supabase-user-1'): Response {
  return new Response(JSON.stringify({
    id,
    email: `${id}@example.com`,
    phone: null,
    phone_confirmed_at: null,
    app_metadata: { provider: 'email' },
    user_metadata: { name: 'Test User' },
  }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

// The provider under test is the introspection one: a developer's .env (local JWKS, issuer, audience) must not turn
// it into the JWKS one, so the config module is loaded without reading .env.
vi.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));

async function createProvider() {
  vi.resetModules();
  delete process.env.SUPABASE_JWKS_URL;
  delete process.env.SUPABASE_JWT_ISSUER;
  delete process.env.SUPABASE_JWT_AUDIENCE;
  const { SupabaseAuthProvider } = await import('../../src/modules/auth/supabase-auth-provider.js');
  return new SupabaseAuthProvider();
}

describe('SupabaseAuthProvider introspection cache', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-06T12:00:00.000Z'));
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('retries a reset once within the same deadline and shares the retry', async () => {
    const fetchMock = vi.mocked(fetch);
    const reset = new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    fetchMock.mockRejectedValueOnce(reset).mockResolvedValueOnce(userResponse());
    const provider = await createProvider();
    const token = makeToken(Math.floor(Date.now() / 1000) + 120);
    await Promise.all([provider.verifyToken(token), provider.verifyToken(token)]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1]?.signal?.aborted).toBe(false);
    fetchMock.mockRejectedValue(reset);
    await expect(provider.verifyToken('other')).rejects.toMatchObject({ statusCode: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('gives a stalled GET one retry and stops at the original five-second deadline', async () => {
    const provider = await createProvider();
    const first = new AbortController();
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms =>
      ms === 5_000 ? deadline.signal : first.signal);
    try {
      const request = vi.mocked(fetch).mockImplementation((_url, init) =>
        new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))));
      const result = provider.verifyToken('slow');
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
      first.abort();
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
      deadline.abort();
      await expect(result).rejects.toMatchObject({ statusCode: 503 });
      expect(timeout.mock.calls).toEqual([[5_000], [2_500]]);
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      timeout.mockRestore();
    }
  });

  it('caches successful introspection by token until expiry', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(userResponse());
    const provider = await createProvider();
    const token = makeToken(Math.floor(Date.now() / 1000) + 120);

    const first = await provider.verifyToken(token);
    const second = await provider.verifyToken(token);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
  });

  it('expires cached introspection after the 60 second max ttl', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(userResponse('user-a'))
      .mockResolvedValueOnce(userResponse('user-b'));
    const provider = await createProvider();
    const token = makeToken(Math.floor(Date.now() / 1000) + 120);

    await provider.verifyToken(token);
    vi.advanceTimersByTime(61_000);
    const second = await provider.verifyToken(token);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(second.subject).toBe('user-b');
  });

  it('does not cache failed introspection', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'bad token' }), { status: 401 }))
      .mockResolvedValueOnce(userResponse('user-after-failure'));
    const provider = await createProvider();
    const token = makeToken(Math.floor(Date.now() / 1000) + 120);

    await expect(provider.verifyToken(token)).rejects.toThrow('Invalid or expired token');
    const second = await provider.verifyToken(token);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(second.subject).toBe('user-after-failure');
  });

  it.each([408, 429, 500, 502, 503])('does not turn an upstream %s into a lost login or cache it', async status => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(new Response('{}', { status })).mockResolvedValueOnce(userResponse('recovered'));
    const provider = await createProvider();
    const token = makeToken(Math.floor(Date.now() / 1000) + 120);
    await expect(provider.verifyToken(token)).rejects.toMatchObject({ statusCode: 503, code: 'EXTERNAL_SERVICE_ERROR' });
    expect((await provider.verifyToken(token)).subject).toBe('recovered');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('does not turn a network failure into an invalid token', async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError('fetch failed'));
    const provider = await createProvider();
    await expect(provider.verifyToken('opaque-token')).rejects.toMatchObject({ statusCode: 503 });
  });

  it('single-flights concurrent introspection for the same token', async () => {
    const fetchMock = vi.mocked(fetch);
    let resolveFetch: (value: Response) => void = () => {};
    fetchMock.mockImplementationOnce(
      () => new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      }),
    );
    const provider = await createProvider();
    const token = makeToken(Math.floor(Date.now() / 1000) + 120);

    const first = provider.verifyToken(token);
    const second = provider.verifyToken(token);
    const third = provider.verifyToken(token);
    resolveFetch(userResponse('single-flight-user'));

    await expect(Promise.all([first, second, third])).resolves.toEqual([
      expect.objectContaining({ subject: 'single-flight-user' }),
      expect.objectContaining({ subject: 'single-flight-user' }),
      expect.objectContaining({ subject: 'single-flight-user' }),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
