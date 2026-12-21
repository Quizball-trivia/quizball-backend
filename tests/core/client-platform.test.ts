import { describe, expect, it } from 'vitest';
import { parseClientPlatform } from '../../src/core/client-platform.js';
import { authRequestContext } from '../../src/http/client-ip.js';
import type { Request } from 'express';

describe('analytics-only signup platform declaration', () => {
  it.each(['web'] as const)('accepts exactly %s', platform => {
    expect(parseClientPlatform(platform)).toBe(platform);
  });
  it.each([undefined, '<script>'])('keeps malformed/missing input unknown: %j', raw => {
    expect(parseClientPlatform(raw)).toBe('unknown');
  });
  it.each(['android'] as const)('carries %s into the auth context without any IP', platform => {
    const context = authRequestContext({ headers: { 'x-quizball-platform': platform }, socket: {} } as Pick<Request, 'headers' | 'socket'>);
    expect(context).toEqual({ clientPlatform: platform });
  });
});
