import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import 'express-async-errors';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeServer, listenOnLoopback } from '../http/loopback-server.js';
import '../setup.js';

const token = 'made-up-token-of-the-shorts-server';
const other = 'made-up-token-of-another-machine';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const h = vi.hoisted(() => ({ user: { id: 'u1', role: 'admin' } as { id: string; role: string } | null, member: { kind: 'human', status: 'active', name: 'Ana' } }));
vi.mock('../../src/http/middleware/auth.js', () => ({ authMiddleware: (req: { user?: unknown }, res: { status: (n: number) => { end: () => void } }, next: () => void) => { if (!h.user) return res.status(401).end(); req.user = h.user; next(); } }));
vi.mock('../../src/modules/hq/hq.service.js', () => ({ hqService: { actingMember: async () => h.member } }));
vi.mock('../../src/db/index.js', () => ({ sql: vi.fn() }));
const { config } = await import('../../src/core/config.js');
const { downloadName, shortsAskBodies, shortsService, shortsViewSchema } = await import('../../src/modules/harness/harness.shorts.js');
const { adminShortsRoutes } = await import('../../src/http/routes/admin-shorts.routes.js');
const { agentShortsRoutes } = await import('../../src/http/routes/agent-shorts.routes.js');
const { agentMakersRoutes } = await import('../../src/http/routes/agent-makers.routes.js');
const { errorHandler } = await import('../../src/http/middleware/error-handler.js');

const app = express();
app.use(express.json(), (req, _res, next) => { (req as { validated?: unknown }).validated = {}; next(); });
app.use('/page', adminShortsRoutes);
app.use('/machine', agentShortsRoutes);
app.use('/makers', agentMakersRoutes);
app.use(errorHandler as never);
let server: Server;
beforeAll(async () => { server = await listenOnLoopback(app); });
afterAll(() => closeServer(server));
const ask = vi.spyOn(shortsService, 'ask');
const sync = vi.spyOn(shortsService, 'sync');

beforeEach(() => {
  h.user = { id: 'u1', role: 'admin' };
  h.member = { kind: 'human', status: 'active', name: 'Ana' };
  ask.mockReset().mockResolvedValue({ waiting: false });
  sync.mockReset().mockResolvedValue({ asks: [], every: 10 });
  (config as { HQ_MACHINE_TOKENS_SHA256?: string }).HQ_MACHINE_TOKENS_SHA256 = `shorts=${sha(token)},server=${sha(other)}`;
});

describe('Shorts in HQ', () => {
  it('leaves each click for the maker, with who asked', async () => {
    const calls: Array<[string, object, string[]]> = [
      ['/page/videos', { url: 'https://youtu.be/abcdefghijk', note: 'the goal' }, ['videos']],
      ['/page/settings', { auto: true }, ['settings']],
      ['/page/creators', { channel: 'Made-up channel', blocked: true }, ['creators']],
      ['/page/videos/-bcdefghijk/names', { names: { p1: 'Bo' } }, ['videos', '-bcdefghijk', 'names']],
      ['/page/s1/comment', { version: 2, text: 'shorter' }, ['s1', 'comment']],
      ['/page/s1/take-back', {}, ['s1', 'take-back']],
      ['/page/s1/decide', { version: 2, state: 'approved' }, ['s1', 'decide']],
      ['/page/s1/posted', { url: '' }, ['s1', 'posted']],
      ['/page/s1/posted', { network: 'tiktok', url: 'https://www.tiktok.com/@ours/video/1' }, ['s1', 'posted']],
      ['/page/s1/post', { version: 2, networks: ['youtube', 'instagram'], now: true }, ['s1', 'post']],
      ['/page/s1/unpost', {}, ['s1', 'unpost']],
      ['/page/settings', { posting: true, times: ['13:00', '19:30'] }, ['settings']],
    ];
    for (const [url, body, path] of calls) {
      expect((await request(server).post(url).send(body)).status).toBe(200);
      expect(ask).toHaveBeenLastCalledWith(path, body, { id: 'u1', name: 'Ana' }, undefined, expect.any(Function));
    }
    ask.mockResolvedValue({ waiting: true });
    expect((await request(server).post('/page/s1/take-back').send({})).status).toBe(202);
  });
  it('takes nothing it does not know, and nothing from outside the team', async () => {
    const bad: Array<[string, object]> = [
      ['/page/s1/decide', { version: 2, state: 'posted' }], ['/page/s1/decide', { state: 'approved' }], ['/page/s1/comment', { version: 1, text: ' a ' }],
      ['/page/s1/posted', { url: 'javascript:alert(1)' }], ['/page/s1/post', { version: 2, networks: ['tiktok'] }], ['/page/s1/post', { version: 2, networks: [] }], ['/page/settings', { times: ['25:00'] }], ['/page/videos', { url: 'x', path: ['settings'] }], ['/page/s..1/comment', { version: 1, text: 'shorter' }],
    ];
    for (const [url, body] of bad) expect((await request(server).post(url).send(body)).status, url).toBe(422);
    expect((await request(server).post('/page/s1/delete').send({})).status).toBe(404);
    h.member = { ...h.member, status: 'left' };
    expect((await request(server).post('/page/s1/take-back').send({})).status).toBe(403);
    h.user = { id: 'u2', role: 'user' };
    expect((await request(server).get('/page')).status).toBe(403);
    h.user = null;
    expect((await request(server).post('/page/s1/take-back').send({})).status).toBe(401);
    expect(ask).not.toHaveBeenCalled();
  });
  it('lets the Shorts server in at its own door only, and no other machine there', async () => {
    const call = (path: string, t?: string) => request(server).post(path).set(t ? { authorization: `Bearer ${t}` } : {}).send({});
    expect((await call('/machine/sync', token)).body).toEqual({ asks: [], every: 10 });
    expect([(await call('/machine/sync')).status, (await call('/machine/sync', other)).status, (await call('/makers/sync', token)).status, (await call('/makers/transfers', token)).status]).toEqual([401, 401, 401, 401]);
    (config as { HQ_MACHINE_TOKENS_SHA256?: string }).HQ_MACHINE_TOKENS_SHA256 = `server=${sha(other)}`;
    expect((await call('/machine/sync', token)).status).toBe(404);
  });
  it('signs only files of its own making', async () => {
    const link = vi.spyOn(shortsService, 'uploadLink').mockResolvedValue({ url: 'https://files.test/x' });
    const up = async (body: object) => (await request(server).post('/machine/upload').set({ authorization: `Bearer ${token}` }).send(body)).status;
    expect(await up({ short: 'a1b2', version: 3 })).toBe(200);
    expect(await up({ video: 'abcdefghijk', person: 'p1' })).toBe(200);
    for (const bad of [{ short: '../x', version: 1 }, { short: 'a1b2' }, { video: 'abcdefghijk', person: 'p/1' }, { short: 'a1', version: 1, video: 'b', person: 'c' }]) expect(await up(bad)).toBe(422);
    expect(link).toHaveBeenCalledTimes(2);
    vi.spyOn(shortsService, 'link').mockResolvedValue({ url: 'https://files.test/y' });
    const show = async (t: string, body: object) => (await request(server).post('/machine/link').set({ authorization: `Bearer ${t}` }).send(body)).status;
    expect([await show(token, { short: 'a1b2', version: 3 }), await show(token, { video: 'abcdefghijk', person: 'p1' }), await show(other, { short: 'a1b2', version: 3 })]).toEqual([200, 422, 401]);
  });
  it('names the download after the Short', () => {
    expect(downloadName('He knows the legend, but… 😭')).toBe('he-knows-the-legend-but.mp4');
    expect(downloadName('ვინ არის?')).toBe('ვინ-არის.mp4');
    expect(downloadName('😭')).toBe('short.mp4');
  });
  it('knows the page the maker sends', () => {
    const view = { maker: { on: true, auto: false, perDay: 2 }, videos: [{ id: 'abcdefghijk', people: null }], shorts: [{ id: 's1', title: 'A', versions: [{ n: 1, at: 'x' }], comments: [] }] };
    expect(shortsViewSchema.parse(view)).toEqual(view);
    expect(shortsViewSchema.safeParse({ ...view, shorts: [{ id: 's1', title: 'A', versions: [] }] }).success).toBe(false);
  });
});

describe('posting again after an unclear try', () => {
  const body = (looked?: unknown) => shortsAskBodies.post.safeParse({ version: 1, networks: ['youtube'], now: true, ...(looked === undefined ? {} : { looked }) }).success;
  it('takes which try a person looked after, never a bare yes', () => {
    expect([body(), body({}), body({ youtube: '2026-12-27T00:00:00+00:00' })]).toEqual([true, true, true]);
    expect([body(true), body({ tiktok: 'x' }), body({ youtube: 'x'.repeat(41) })]).toEqual([false, false, false]);
  });
});
