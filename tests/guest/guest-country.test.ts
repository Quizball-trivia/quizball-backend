import { describe, expect, it, vi } from 'vitest';
import { guestCountry } from '../../src/modules/guest/guest-country.js';
import { resolveTrustedClientIp } from '../../src/http/client-ip.js';

describe('guest country', () => {
  it('resolves IPv4 and IPv6 locally', () => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    try {
      expect(guestCountry('8.8.8.8')).toBe('US');
      expect(guestCountry('2001:4860:4860::8888')).toBe('US');
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  });
  it.each([undefined, '', 'bad', '127.0.0.1', '::1', '10.2.3.4', '192.0.2.1', '2001:db8::1'])('leaves %s unknown', ip => {
    expect(guestCountry(ip)).toBeNull();
  });
  it('ignores caller-provided location and forwarding headers', () => {
    const req = { headers: { 'cf-ipcountry': 'GB', 'x-forwarded-for': '8.8.8.8' } };
    expect(guestCountry(resolveTrustedClientIp(req as never, 'prod'))).toBeNull();
  });
});
