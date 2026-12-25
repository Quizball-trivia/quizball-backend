import express from 'express';
import request from 'supertest';
import type http from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';
import { closeServer, listenOnLoopback } from '../http/loopback-server.js';
import { GUEST_ACCOUNT, MEMBER, MEMBER_ID } from '../http/fake-auth.js';

const svc = vi.hoisted(() => ({
  recordEvents: vi.fn(async () => 1), serve: vi.fn(async (country: string | null) => ({ market: country?.toLowerCase() ?? null })),
  catalogue: vi.fn(async () => ({ markets: [] })), me: vi.fn(async (u: unknown) => ({ user: u, advertisers: [] })),
  createLead: vi.fn(async () => ({ id: 'lead' })), submit: vi.fn(async () => ({ campaign: {} })), overview: vi.fn(async () => ({})),
  createCreative: vi.fn(async () => ({ id: 'creative' })), cancelTopup: vi.fn(async () => ({ topup: {} })), report: vi.fn(async () => ({ daily: [{ day: '2027-01-04', impressions: 5, shows: 9, secondsInView: 30, clicks: 1 }] })),
}));
vi.mock('../../src/http/middleware/auth.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/http/middleware/auth.js')>();
  const { fakeAuth } = await import('../http/fake-auth.js');
  return { ...real, ...fakeAuth(real) };
});
vi.mock('../../src/modules/ads/ads.serve.js', () => ({ adsServe: { serve: svc.serve, recordEvents: svc.recordEvents } }));
vi.mock('../../src/modules/ads/ads.catalogue.js', () => ({ adsCatalogue: { get: svc.catalogue } }));
vi.mock('../../src/modules/ads/ads.accounts.js', () => ({ adsAccounts: { me: svc.me, createLead: svc.createLead, createCreative: svc.createCreative } }));
vi.mock('../../src/modules/ads/ads.campaigns.js', () => ({ adsCampaigns: { submit: svc.submit, report: svc.report }, reportCsv: () => 'day\n' }));
vi.mock('../../src/modules/ads/ads.billing.js', () => ({ adsBilling: { cancelTopup: svc.cancelTopup }, ADS_TOPUP_KIND: 'ads_topup' }));
vi.mock('../../src/modules/ads/ads.admin.js', () => ({ adsAdmin: { overview: svc.overview } }));
vi.mock('../../src/modules/ads/ads.settlement.js', () => ({}));

const { adsRoutes } = await import('../../src/http/routes/ads.routes.js');
const { adminAdsRoutes } = await import('../../src/http/routes/admin-ads.routes.js');
const { adsDeliveryRoutes } = await import('../../src/http/routes/ads-delivery.routes.js');
const { mountRouteBodyParsers } = await import('../../src/http/route-body-parsers.js');
const { errorHandler } = await import('../../src/http/middleware/index.js');

const LINE = '5f0c8b1e-6f0a-4c1e-9f43-0d0f6f1f2a11';
const CID = '7a1c8b1e-6f0a-4c1e-9f43-0d0f6f1f2a22';
const good = { token: 'v1.tr.abc123.AAAAAAAAAAAA.signature-signature-signature', viewer: 'viewer-000001', session: 'session-000001', game: 'kickoff', device: 'phone', events: [{ lineId: LINE, type: 'impression' }] };

describe('QuizBall Ads routes', () => {
  let server: http.Server;
  beforeAll(async () => {
    const app = express();
    app.set('trust proxy', 1);
    // As in app.ts: serving and delivery reports come first, with their own limits and parser.
    app.use('/api/v1/ads', adsDeliveryRoutes);
    mountRouteBodyParsers(app);
    app.use(express.json({ limit: '1mb' }));
    app.use('/api/v1/ads', adsRoutes);
    app.use('/api/v1/admin/ads', adminAdsRoutes);
    app.use(errorHandler);
    server = await listenOnLoopback(app);
  });
  afterAll(() => closeServer(server));
  beforeEach(() => { for (const fn of Object.values(svc)) fn.mockClear(); });

  it('serves the catalogue to anyone, cacheable for five minutes', async () => {
    const res = await request(server).get('/api/v1/ads/public/catalogue');
    expect([res.status, res.headers['cache-control']]).toEqual([200, 'public, max-age=300']);
  });

  it('takes a lead without an account and refuses a malformed one', async () => {
    expect((await request(server).post('/api/v1/ads/public/leads').send({ company: 'Co', email: 'A@Example.com', wants: ['cup'], budget: '', notes: '' })).status).toBe(201);
    expect(svc.createLead).toHaveBeenCalledWith(expect.objectContaining({ email: 'a@example.com' }));
    expect((await request(server).post('/api/v1/ads/public/leads').send({ company: '', email: 'nope' })).status).toBe(422);
    expect((await request(server).post('/api/v1/ads/public/leads').send({ company: 'Co', email: 'a@example.com', stage: 'won' })).status).toBe(422);
  });

  it('serves without an account and without a lookup; the country override works outside production', async () => {
    // No edge header and a loopback address: country unknown, which is served as "every other country".
    expect((await request(server).get('/api/v1/ads/serve')).body).toEqual({ market: null });
    expect((await request(server).get('/api/v1/ads/serve').set('CF-IPCountry', 'GE')).body).toEqual({ market: 'ge' });
    expect((await request(server).get('/api/v1/ads/serve').set('CF-IPCountry', 'XX')).body).toEqual({ market: null });
    expect((await request(server).get('/api/v1/ads/serve?country=tr').set('CF-IPCountry', 'GE')).body).toEqual({ market: 'tr' });
    expect((await request(server).get('/api/v1/ads/serve?country=turkey')).body).toEqual({ market: null });
    // A signed-in caller is not looked up: serving never touches the database on the way in.
    const res = await request(server).get('/api/v1/ads/serve').set(MEMBER);
    expect([res.status, res.headers['cache-control']]).toEqual([200, 'private, no-store']);
  });

  it('always answers a delivery report with an empty 204, and only counts a well-formed one', async () => {
    const post = (body: unknown, type = 'application/json') => request(server).post('/api/v1/ads/events').set('Content-Type', type).send(typeof body === 'string' ? body : JSON.stringify(body));
    const ok = await post(good);
    expect([ok.status, ok.text]).toEqual([204, '']);
    expect(svc.recordEvents).toHaveBeenCalledTimes(1);
    expect(svc.recordEvents).toHaveBeenCalledWith(good, '127.0.0.1');
    // sendBeacon posts text/plain.
    expect((await post(JSON.stringify(good), 'text/plain')).status).toBe(204);
    expect(svc.recordEvents).toHaveBeenCalledTimes(2);
    const bad = [
      {}, [], { ...good, token: undefined }, { ...good, token: 'short' }, { ...good, token: 'x'.repeat(161) }, { ...good, viewer: 'short' }, { ...good, session: 'x'.repeat(65) }, { ...good, device: 'fridge' }, { ...good, game: 'g'.repeat(33) },
      { ...good, events: [] }, { ...good, events: Array.from({ length: 41 }, () => good.events[0]) },
      { ...good, events: [{ lineId: 'not-a-uuid', type: 'impression' }] }, { ...good, events: [{ lineId: LINE, type: 'purchase' }] },
      { ...good, events: [{ lineId: LINE, type: 'time', value: 'ten' }] }, { ...good, viewer: "a'; DROP TABLE ads.ledger; --" },
    ];
    for (const body of bad) {
      const res = await post(body);
      expect([res.status, res.text]).toEqual([204, '']);
    }
    expect(svc.recordEvents).toHaveBeenCalledTimes(2);
    // Too big to be a report, or not JSON at all: dropped before it is read, with the same empty 204.
    for (const res of [await post({ ...good, pad: 'x'.repeat(20_000) }), await post('{"viewer": '), await post('null')]) {
      expect([res.status, res.text]).toEqual([204, '']);
    }
    expect(svc.recordEvents).toHaveBeenCalledTimes(2);
  });

  it('keeps the advertiser API for signed-in, full accounts', async () => {
    expect((await request(server).get('/api/v1/ads/me')).status).toBe(401);
    expect((await request(server).get('/api/v1/ads/me').set(GUEST_ACCOUNT)).status).toBe(403);
    const mine = await request(server).get('/api/v1/ads/me').set(MEMBER);
    expect([mine.status, mine.body.user.id]).toEqual([200, MEMBER_ID]);
    expect((await request(server).post(`/api/v1/ads/campaigns/${CID}/submit`).set(GUEST_ACCOUNT)).status).toBe(403);
    expect((await request(server).post(`/api/v1/ads/campaigns/${CID}/submit`).set(MEMBER)).status).toBe(200);
    expect(svc.submit).toHaveBeenCalledWith(MEMBER_ID, CID, undefined);
    expect((await request(server).post(`/api/v1/ads/campaigns/${CID}/submit`).set(MEMBER).send({ expectedTotalCents: 24000 })).status).toBe(200);
    expect(svc.submit).toHaveBeenLastCalledWith(MEMBER_ID, CID, 24000);
    expect((await request(server).post('/api/v1/ads/campaigns/not-a-uuid/submit').set(MEMBER)).status).toBe(422);
    expect(svc.submit).toHaveBeenCalledTimes(2);
  });

  it('returns the report as CSV on request', async () => {
    const res = await request(server).get(`/api/v1/ads/campaigns/${CID}/report?format=csv`).set(MEMBER);
    expect([res.status, res.headers['content-type'], res.text]).toEqual([200, 'text/csv; charset=utf-8', 'day\n']);
    expect((await request(server).get(`/api/v1/ads/campaigns/${CID}/report?format=xls`).set(MEMBER)).status).toBe(422);
  });

  it('reads a 2 MB creative upload only for a signed-in caller', async () => {
    const body = { name: 'Board', spec: { text: 'ACME', line: '', bg: '#000000', fg: '#ffffff' }, imageDataUrl: `data:image/png;base64,${'A'.repeat(2_700_000)}` };
    // No token: refused before the body is read (a small one here; a large one is cut off mid-upload).
    expect((await request(server).post(`/api/v1/ads/advertisers/${CID}/creatives`).send({ name: 'x' })).status).toBe(401);
    expect((await request(server).post(`/api/v1/ads/advertisers/${CID}/creatives`).set(MEMBER).send(body)).status).toBe(201);
    expect((await request(server).post(`/api/v1/ads/advertisers/${CID}/creatives`).set(MEMBER).send({ ...body, imageDataUrl: 'A'.repeat(3_200_000) })).status).toBe(422);
    expect((await request(server).post(`/api/v1/ads/advertisers/${CID}/creatives`).set(MEMBER).send({ ...body, spec: { ...body.spec, bg: 'red' } })).status).toBe(422);
  });

  it('has the new routes behind the same guards', async () => {
    const TID = '8b1c8b1e-6f0a-4c1e-9f43-0d0f6f1f2a33';
    expect((await request(server).post(`/api/v1/ads/advertisers/${CID}/topups/${TID}/cancel`)).status).toBe(401);
    expect((await request(server).post(`/api/v1/ads/advertisers/${CID}/topups/${TID}/cancel`).set(GUEST_ACCOUNT)).status).toBe(403);
    expect((await request(server).post(`/api/v1/ads/advertisers/${CID}/topups/not-a-uuid/cancel`).set(MEMBER)).status).toBe(422);
    expect((await request(server).post(`/api/v1/ads/advertisers/${CID}/topups/${TID}/cancel`).set(MEMBER)).status).toBe(200);
    expect(svc.cancelTopup).toHaveBeenCalledWith(MEMBER_ID, CID, TID);
    expect((await request(server).post(`/api/v1/admin/ads/advertisers/${CID}/unblock`).set(MEMBER)).status).toBe(403);
    expect((await request(server).post(`/api/v1/admin/ads/advertisers/${CID}/credit`).set(MEMBER).send({ amountCents: 100, note: 'x', key: 'ticket-0001' })).status).toBe(403);
  });

  it('keeps the staff API for admins', async () => {
    expect((await request(server).get('/api/v1/admin/ads/overview')).status).toBe(401);
    expect((await request(server).get('/api/v1/admin/ads/overview').set(MEMBER)).status).toBe(403);
    expect((await request(server).put('/api/v1/admin/ads/rate-card').set(MEMBER).send({})).status).toBe(403);
    expect(svc.overview).not.toHaveBeenCalled();
  });
});
