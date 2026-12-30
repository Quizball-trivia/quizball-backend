import 'express-async-errors';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { loopbackRequest } from '../http/loopback-server.js';

const analytics = vi.hoisted(() => ({ trackEvent: vi.fn() }));
vi.mock('../../src/core/analytics.js', () => ({ trackEvent: analytics.trackEvent }));

import { resetPartnerConfigCache, sha256Hex, type PartnerConfig } from '../../src/modules/partners/partner-config.js';
import { parsePartnerInput, partnerErrorHandler } from '../../src/modules/partners/partner-errors.js';
import { machineRateLimiter, partnerMachineAuth, type BucketStore } from '../../src/modules/partners/partner-machine-auth.js';
import { REFUSAL_EVENTS_PER_MINUTE, resetPartnerRefusalLimit, trackPartnerRefusal } from '../../src/modules/partners/partner-refusals.js';
import { initBodySchema } from '../../src/modules/partners/partner-sessions.service.js';

const KEY = 'k'.repeat(64);
const HERE = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
const config = (allowedCidrs: string[]): PartnerConfig => ({
  slug: 'freecroco',
  environment: 'test',
  inboundKeySha256: [sha256Hex(KEY)],
  allowedCidrs,
  launchBaseUrl: 'https://staging-freecroco.quizball.io',
});
const useConfig = (value: PartnerConfig | null) => {
  if (value) process.env.PARTNER_FREECROCO_CONFIG = JSON.stringify(value);
  else delete process.env.PARTNER_FREECROCO_CONFIG;
  resetPartnerConfigCache();
};
const valid = { playerId: 'player-1', language: 'ka', channel: 'WEB', requestId: 'init-1', username: 'Nika' };
// Events go out after the response has finished; give that a turn of the event loop before looking.
const events = async () => {
  await new Promise((resolve) => setImmediate(resolve));
  return analytics.trackEvent.mock.calls.map(([event, distinctId, properties]) => ({ event, distinctId, ...properties }));
};
const machineEvent = { event: 'partner_request_refused', distinctId: 'partner:freecroco:test', partner_slug: 'freecroco', partner_environment: 'test', caller: 'machine' };

function app(): express.Express {
  const a = express();
  a.use(express.json({ limit: '64kb' }));
  const openLimiter: BucketStore = { take: async () => [true, 0] };
  const machine = [partnerMachineAuth[0], machineRateLimiter(openLimiter, openLimiter)];
  a.post('/sessions/init', ...machine, (req, res) => { res.json(parsePartnerInput(initBodySchema, req.body)); });
  a.use(partnerErrorHandler);
  return a;
}

beforeEach(() => {
  analytics.trackEvent.mockClear();
  resetPartnerRefusalLimit();
});
afterEach(() => useConfig(null));

describe("the partner's server", () => {
  it('a refused body names the field and never its content', async () => {
    useConfig(config(HERE));
    const res = await (await loopbackRequest(app())).post('/sessions/init').set('x-api-key', KEY).send({ ...valid, language: 'SECRET_LANG' });
    expect(res.status).toBe(400);
    expect(await events()).toEqual([{ ...machineEvent, reason: 'invalid_request', status: 400, route: '/sessions/init', contentType: 'application/json', field: 'language', issue: 'invalid_enum_value' }]);
    expect(JSON.stringify(analytics.trackEvent.mock.calls)).not.toContain('SECRET');
  });
});

describe('event cap', () => {
  const refusal = { slug: 'freecroco', environment: 'test', reason: 'unknown_key', status: 401, caller: 'machine' as const };
  const turn = () => new Promise((resolve) => setImmediate(resolve));
  const sent = async () => { await turn(); return analytics.trackEvent.mock.calls.length; };
  const at = (ms: number) => () => ms;

  it('sends at most the cap in any 60 seconds and says how many were dropped', async () => {
    trackPartnerRefusal(refusal, undefined, at(1_000));
    for (let i = 1; i < REFUSAL_EVENTS_PER_MINUTE; i += 1) trackPartnerRefusal(refusal, undefined, at(60_000));
    for (let i = 0; i < 7; i += 1) trackPartnerRefusal(refusal, undefined, at(60_500));
    expect(await sent()).toBe(REFUSAL_EVENTS_PER_MINUTE);
    // The first event has left the window; the nine sent at 60 s have not, so exactly one more fits.
    trackPartnerRefusal(refusal, undefined, at(61_000));
    trackPartnerRefusal(refusal, undefined, at(61_001));
    expect(await sent()).toBe(REFUSAL_EVENTS_PER_MINUTE + 1);
    expect(analytics.trackEvent.mock.calls.at(-1)?.[2]).toMatchObject({ dropped_before: 7 });
    trackPartnerRefusal(refusal, undefined, at(120_001));
    expect(await sent()).toBe(REFUSAL_EVENTS_PER_MINUTE + 2);
    expect(analytics.trackEvent.mock.calls.at(-1)?.[2]).toMatchObject({ dropped_before: 1 });
  });

  it('is counted when the event is sent: responses that finish together cannot pass the cap together', async () => {
    let now = 1_000;
    const stalled = Array.from({ length: 2 * REFUSAL_EVENTS_PER_MINUTE }, () => new EventEmitter() as unknown as express.Response);
    stalled.forEach((res, i) => {
      if (i === REFUSAL_EVENTS_PER_MINUTE) now = 62_000;
      trackPartnerRefusal(refusal, res, () => now);
    });
    expect(await sent()).toBe(0);
    for (const res of stalled) (res as unknown as EventEmitter).emit('finish');
    for (const res of stalled) (res as unknown as EventEmitter).emit('close');
    expect(await sent()).toBe(REFUSAL_EVENTS_PER_MINUTE);
  });

  it('nothing is sent before the caller has its answer, and a failing analytics client never reaches the caller', async () => {
    analytics.trackEvent.mockImplementationOnce(() => { throw new Error('posthog down'); });
    expect(() => trackPartnerRefusal(refusal, undefined, at(1_000))).not.toThrow();
    expect(analytics.trackEvent).not.toHaveBeenCalled();
    expect(await sent()).toBe(1);
  });
});
