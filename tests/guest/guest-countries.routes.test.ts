import 'express-async-errors';
import type { Server } from 'node:http';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { errorHandler, requestIdMiddleware } from '../../src/http/middleware/index.js';
import { closeServer, listenOnLoopback } from '../http/loopback-server.js';
import '../setup.js';

// The doors of the four solo games with questions of a country, for players without an account: which open, and what the home
// page is told. The sets themselves: tests/local-desk/guest-days.db.integration.test.ts.

const TOKEN = 'ab'.repeat(32);
const from = vi.hoisted(() => ({ country: 'TR' as string | null, asked: 0 }));
const db = vi.hoisted(() => ({ policies: [] as Array<{ key: string; value: unknown }>, sets: [] as unknown[], asked: 0 }));

vi.mock('../../src/core/local-country.js', () => ({ localCountry: () => { from.asked += 1; return from.country; } }));
vi.mock('../../src/db/index.js', async (orig) => {
  const sql = Object.assign(async (q: TemplateStringsArray) => { db.asked += 1; const text = q.join(''); return text.includes('harness.policies') ? [...db.policies, { key: '(guest days)', value: db.sets.length ? { held: { moneyDrop: ['x'] }, sets: db.sets } : null }] : []; }, { json: (x: unknown) => x, array: (x: unknown) => x });
  return { ...(await orig<typeof import('../../src/db/index.js')>()), sql, withStatementTimeout: (run: (tx: unknown) => unknown) => run(sql) };
});
vi.mock('../../src/http/middleware/guest-http-budget.js', async (orig) => ({ ...(await orig<typeof import('../../src/http/middleware/guest-http-budget.js')>()), guestHttpBudget: () => (_req: express.Request, _res: express.Response, next: express.NextFunction) => next() }));
vi.mock('../../src/modules/guest/guest.middleware.js', async (orig) => ({
  ...(await orig<typeof import('../../src/modules/guest/guest.middleware.js')>()),
  guestAuthMiddleware: (req: express.Request, _res: express.Response, next: express.NextFunction) => { req.guest = { id: 'guest-1', locale: 'tr', linkedUserId: null } as express.Request['guest']; next(); },
}));

const { config } = await import('../../src/core/config.js');
const { guestRoutes } = await import('../../src/http/routes/guest.routes.js');
const { localContentRoutes } = await import('../../src/http/routes/local-content.routes.js');
const { dailyChallengeAttempts } = await import('../../src/modules/daily-challenges/verified/attempt.service.js');
const { forgetLocalSwitch, readLocalSwitch } = await import('../../src/modules/daily-challenges/local-questions.js');
const { utcDay } = await import('../../src/modules/daily-challenges/guest-days.js');
const { makeGuestDays } = await import('../../src/modules/daily-challenges/guest-days.maker.js');
const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
const { setRewardsEnabledForTests } = await import('../../src/modules/rewards/rewards.service.js');

const was = { http: config.GUEST_HTTP_ENABLED, verified: config.SEASON3_VERIFIED_DAILIES_ENABLED };
const NOTHING = { country: null, games: { moneyDrop: 0, careerPath: 0, missingXi: 0, countdown: 0 } };
const LOCAL = ['moneyDrop', 'careerPath', 'missingXi', 'countdown'];
let app: Server;
const start = (game: string) => request(app).post(`/api/v1/guest/daily-challenges/${game}/session?locale=tr`).set('x-guest-token', TOKEN);
const me = (headers: Record<string, string> = {}) => request(app).get('/api/v1/local-content/me').set(headers);
const starts = vi.spyOn(dailyChallengeAttempts, 'start');
const underWay = vi.spyOn(dailyChallengeAttempts, 'underWay');

/** Money Drop has a set of the Turkish guests with two questions of the country, Career Path one with none left. */
const on = async (over: Record<string, unknown> = {}) => {
  db.policies = Object.entries({ 'local-content.on': true, 'local-content.guests': true, 'local-content.market.tr.on': true, 'local-content.places.money-drop': 2, 'local-content.places.career-path': 1, 'local-content.places.countdown': 1, ...over }).map(([key, value]) => ({ key, value }));
  const day = utcDay(new Date());
  db.sets = [['moneyDrop', 'tr', 2], ['careerPath', 'tr', 0]].map(([game, country, open]) => ({ day, game, country, questions: ['x'], own: ['x'], instead: ['y'], spares: [], open }));
  await readLocalSwitch();
  db.asked = 0; from.asked = 0;
};

describe('the solo games of a country, without an account', () => {
  beforeAll(async () => {
    const server = express().use(express.json()).use(requestIdMiddleware).use('/api/v1/guest', guestRoutes).use('/api/v1/local-content', localContentRoutes).use(errorHandler);
    app = await listenOnLoopback(server);
  });
  afterAll(async () => { Object.assign(config, { GUEST_HTTP_ENABLED: was.http, SEASON3_VERIFIED_DAILIES_ENABLED: was.verified }); setRewardsEnabledForTests(null); await closeServer(app); });
  beforeEach(() => {
    Object.assign(config, { GUEST_HTTP_ENABLED: true, SEASON3_VERIFIED_DAILIES_ENABLED: true }); setRewardsEnabledForTests(true);
    forgetLocalSwitch(); db.sets = []; from.country = 'TR'; from.asked = 0; db.asked = 0;
    starts.mockReset().mockResolvedValue({ attempt: { id: 'a' } }); underWay.mockReset().mockResolvedValue(false);
  });

  it('off, every answer is the one of today, and neither the address nor the database is asked', async () => {
    const closed = (await start('trueFalse')).body;
    const same = async (what: string) => {
      db.asked = 0; from.asked = 0; underWay.mockClear();
      for (const game of LOCAL) { const res = await start(game); expect([res.status, res.body.code, res.body.message], `${what} ${game}`).toEqual([404, closed.code, 'Daily challenge not available']); }
      const told = await me();
      expect([told.status, told.body, told.headers['cache-control']], what).toEqual([200, NOTHING, 'private, no-store']);
      expect([db.asked, from.asked, underWay.mock.calls.length], what).toEqual([0, 0, 0]);
    };
    await same('never read');
    for (const off of ['local-content.guests', 'local-content.on']) { await on({ [off]: false }); db.sets = []; await readLocalSwitch(); await same(off); }
    expect(starts).not.toHaveBeenCalled();
  });

  it('on, a guest from there starts the game with a set, for their country; the home page has its number, with a guest session and without', async () => {
    await on();
    expect((await me()).body).toEqual({ country: 'tr', games: { ...NOTHING.games, moneyDrop: 2 } });
    expect((await me({ 'x-guest-token': TOKEN })).body).toEqual({ country: 'tr', games: { ...NOTHING.games, moneyDrop: 2 } });
    expect(db.asked).toBe(0);
    expect((await start('moneyDrop')).status).toBe(200);
    expect(starts.mock.calls).toEqual([[{ kind: 'guest', guestId: 'guest-1', country: 'tr' }, 'moneyDrop', 'tr']]);
    // Too few questions, no set at all, or no place in that game: as today.
    for (const game of ['careerPath', 'countdown', 'missingXi', 'trueFalse', 'cardDetective']) expect((await start(game)).status, game).toBe(404);
    expect(starts).toHaveBeenCalledTimes(1);
    // Stat Sniper is what it was.
    await start('statSniper');
    expect(starts).toHaveBeenLastCalledWith({ kind: 'guest', guestId: 'guest-1' }, 'statSniper', 'tr');
  });

  it('from another country, or an address nobody knows, it is closed', async () => {
    await on();
    for (const code of ['ES', 'AT', null]) {
      from.country = code;
      expect((await start('moneyDrop')).status, String(code)).toBe(404);
      expect((await me()).body, String(code)).toEqual(NOTHING);
    }
  });

  it('never the old way: without the server\'s own record of the play these four are closed, switched on or off', async () => {
    const old = vi.spyOn(dailyChallengesService, 'getGuestChallengeSession').mockResolvedValue({} as never);
    const complete = vi.spyOn(dailyChallengesService, 'completeChallengeForGuest').mockResolvedValue({} as never);
    config.SEASON3_VERIFIED_DAILIES_ENABLED = false;
    for (const guests of [false, true]) {
      await on({ 'local-content.guests': guests });
      for (const game of LOCAL) {
        expect((await start(game)).status, game).toBe(404);
        expect((await request(app).post(`/api/v1/guest/daily-challenges/${game}/complete`).set('x-guest-token', TOKEN).send({ score: 1 })).status, game).toBe(404);
      }
    }
    expect([old.mock.calls.length, complete.mock.calls.length]).toEqual([0, 0]);
    // The others are what they were.
    expect((await start('trueFalse')).status).toBe(200);
    expect(old).toHaveBeenCalledTimes(1);
  });

  it('the timer asks nothing while guests are off', async () => {
    await on({ 'local-content.guests': false });
    await makeGuestDays();
    expect(db.asked).toBe(0);
  });

  it('one who is in the middle of a set goes on with it, also from elsewhere', async () => {
    await on();
    from.country = 'ES'; underWay.mockResolvedValue(true);
    expect((await start('moneyDrop')).status).toBe(200);
    expect(starts).toHaveBeenLastCalledWith({ kind: 'guest', guestId: 'guest-1' }, 'moneyDrop', 'tr');
    // Not in a game that has no such sets.
    expect((await start('trueFalse')).status).toBe(404);
    // Also when guests were switched off since; one who has not begun is not let in, and no address is looked up.
    await on({ 'local-content.guests': false });
    expect((await start('moneyDrop')).status).toBe(200);
    underWay.mockResolvedValue(false);
    expect((await start('moneyDrop')).status).toBe(404);
    expect(from.asked).toBe(0);
  });

  it('when the switches cannot be read again a new guest is let in for one minute more, and one who has begun goes on', async () => {
    await on();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
      later(119_000);
      expect((await start('moneyDrop')).status).toBe(200);
      expect((await me()).body.games.moneyDrop).toBe(2);
      later(2_000);
      expect((await start('moneyDrop')).status).toBe(404);
      expect((await me()).body).toEqual(NOTHING);
      underWay.mockResolvedValue(true);
      expect((await start('moneyDrop')).status).toBe(200);
    } finally { vi.useRealTimers(); }
  });
});
