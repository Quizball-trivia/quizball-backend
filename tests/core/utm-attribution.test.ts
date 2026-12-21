import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseUtmAttribution } from '../../src/core/utm-attribution.js';

const NOW = Date.parse('2026-08-31T12:00:00.000Z');

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

const valid = {
  utm_source: 'tiktok',
  utm_medium: 'creator',
  utm_campaign: 'quizball-launch',
  captured_at: '2026-08-30T18:00:00.000Z',
};

describe('parseUtmAttribution', () => {
  it('decodes a well-formed header', () => {
    expect(parseUtmAttribution(encode(valid), NOW)).toEqual(valid);
  });

  it.each([
    ['not base64/JSON', 'not-a-payload'],
  ])('returns null for a %s header', (_label, raw) => {
    expect(parseUtmAttribution(raw as string | undefined, NOW)).toBeNull();
  });

  it('rejects values with characters that do not belong in a campaign tag', () => {
    expect(parseUtmAttribution(encode({ ...valid, utm_source: 'tik tok' }), NOW)).toBeNull();
    expect(parseUtmAttribution(encode({ ...valid, utm_campaign: '<script>' }), NOW)).toBeNull();
  });

  it('rejects an oversized header without parsing it', () => {
    const huge = encode({ ...valid, utm_campaign: 'a'.repeat(600) });
    expect(parseUtmAttribution(huge, NOW)).toBeNull();
  });

  it('rejects a payload older than the 30-day window', () => {
    const stale = { ...valid, captured_at: '2026-07-01T00:00:00.000Z' };
    expect(parseUtmAttribution(encode(stale), NOW)).toBeNull();
  });

  it('rejects a payload captured in the future beyond clock skew', () => {
    const future = { ...valid, captured_at: '2026-08-31T12:30:00.000Z' };
    expect(parseUtmAttribution(encode(future), NOW)).toBeNull();
  });
});

describe('authRequestContext carries UTM for the signup path', () => {
  // authRequestContext reads the real clock; pin it so the fixture never ages past the 30-day window.
  beforeEach(() => { vi.useFakeTimers({ now: NOW, toFake: ['Date'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('includes parsed UTM alongside the client IP', async () => {
    const { authRequestContext } = await import('../../src/http/client-ip.js');
    const req = {
      headers: {
        'x-real-ip': '203.0.113.7',
        'x-quizball-utm': encode(valid),
      },
      socket: {},
    } as never;
    const context = authRequestContext(req);
    expect(context?.utm).toEqual(valid);
  });
});
