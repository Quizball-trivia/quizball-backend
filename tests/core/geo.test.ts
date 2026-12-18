import { afterEach, describe, expect, it, vi } from 'vitest';
import { detectCountryFromHeaders } from '../../src/core/geo.js';

describe('detectCountryFromHeaders', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses the Cloudflare country header when present', async () => {
    await expect(detectCountryFromHeaders({ 'cf-ipcountry': 'ge' }, '203.0.113.10')).resolves.toBe('GE');
  });

  it('uses accept-language as a localhost fallback', async () => {
    await expect(detectCountryFromHeaders({ 'accept-language': 'en-MA,en;q=0.9' }, '127.0.0.1')).resolves.toBe('MA');
  });

  it('uses the forwarded client IP before the socket IP fallback', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ status: 'success', country: 'Georgia', countryCode: 'GE' }),
    } as Response);

    await expect(
      detectCountryFromHeaders({ 'x-forwarded-for': '198.51.100.10, 10.0.0.1' }, '127.0.0.1')
    ).resolves.toBe('GE');

    expect(fetchMock).toHaveBeenCalledWith(
      'http://ip-api.com/json/198.51.100.10?fields=status,country,countryCode',
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
  });
});

it('shares backfills, stops waiting at 250 ms, and keeps phone availability independent', async () => {
  vi.useFakeTimers();
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => new Promise((_, reject) => {
    init!.signal!.addEventListener('abort', () => reject(new Error('aborted')));
  }));
  try {
    const ip = '192.0.2.2';
    const first = detectCountryFromHeaders({}, ip, 'backfill');
    const second = detectCountryFromHeaders({}, ip, 'backfill');
    const phone = detectCountryFromHeaders({}, ip);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(250);
    expect(await Promise.all([first, second])).toEqual([null, null]);
    expect(fetch.mock.calls[1][1]?.signal?.aborted).toBe(false);
    fetch.mockResolvedValueOnce(new Response(JSON.stringify({ status: 'success', countryCode: 'ge' })));
    expect(await detectCountryFromHeaders({}, ip, 'backfill')).toBe('GE');
    await vi.advanceTimersByTimeAsync(2750);
    expect(await phone).toBeNull();
  } finally {
    vi.useRealTimers();
    fetch.mockRestore();
  }
});

it('resolves the Railway edge IP locally on both phone and game paths', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected external lookup'));
  try {
    const headers = { 'x-real-ip': '31.146.0.1', 'x-forwarded-for': '8.8.8.8' };
    expect(await detectCountryFromHeaders(headers, undefined)).toBe('GE');
    expect(await detectCountryFromHeaders(headers, undefined, 'backfill')).toBe('GE');
    expect(await detectCountryFromHeaders({ 'x-real-ip': '::ffff:8.8.8.8' }, undefined)).toBe('US');
    expect(await detectCountryFromHeaders({ ...headers, 'cf-ipcountry': 'fr' }, undefined)).toBe('FR');
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});
