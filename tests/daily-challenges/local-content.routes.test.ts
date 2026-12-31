import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ user: undefined as { id: string; country: string } | undefined, asked: 0 }));
const db = vi.hoisted(() => ({ policies: [] as Array<{ key: string; value: unknown }>, today: vi.fn(), open: vi.fn() }));
const cache = vi.hoisted(() => ({ kept: new Map<string, unknown>(), seconds: [] as number[] }));

vi.mock('../../src/http/middleware/auth.js', () => ({ optionalAuthMiddleware: (req: { user?: unknown }, _res: unknown, next: () => void) => { auth.asked += 1; req.user = auth.user; next(); } }));
vi.mock('../../src/db/index.js', () => ({ sql: Object.assign(async () => db.policies, { json: (x: unknown) => x }), withStatementTimeout: (run: (tx: unknown) => unknown) => run((q: TemplateStringsArray) => (q.join('').includes('local_open_now') ? db.open() : db.today())) }));
vi.mock('../../src/core/json-cache.js', () => { const keep = async (key: string, seconds: number, load: () => Promise<unknown>) => { cache.seconds.push(seconds); if (!cache.kept.has(key)) cache.kept.set(key, await load()); return cache.kept.get(key); }; return { deleteJsonCacheKeys: async () => undefined, getOrLoadJson: keep, getOrLoadJsonOnce: keep }; });

const { localContentRoutes } = await import('../../src/http/routes/local-content.routes.js');
const { forgetLocalSwitch, readLocalSwitch } = await import('../../src/modules/daily-challenges/local-questions.js');

const NOTHING = { country: null, games: { moneyDrop: 0, careerPath: 0, missingXi: 0, countdown: 0 } };
const app = express().use('/api/v1/local-content', localContentRoutes);
const ask = async () => { const res = await request(app).get('/api/v1/local-content/me'); expect(res.status).toBe(200); expect(res.headers['cache-control']).toBe('private, no-store'); return res.body; };
const on = async (...games: string[]) => { db.policies = [{ key: 'local-content.on', value: true }, { key: 'local-content.market.uk.on', value: true }, ...games.map((g) => ({ key: `local-content.places.${g}`, value: 1 }))]; await readLocalSwitch(); };

describe('GET /api/v1/local-content/me', () => {
  beforeEach(() => {
    auth.user = { id: 'tarn', country: 'GB' }; auth.asked = 0; cache.kept.clear(); cache.seconds = []; vi.useRealTimers();
    db.today.mockReset().mockResolvedValue([{ game: 'moneyDrop', places: 1 }, { game: 'countdown', places: 0 }]);
    db.open.mockReset().mockResolvedValue([{ game: 'moneyDrop', places: 1, soft: ['a'], hard: [] }]);
    forgetLocalSwitch();
  });

  it('while everything is off it answers without looking at who asks', async () => {
    expect(await ask()).toEqual(NOTHING);
    expect([auth.asked, db.today.mock.calls.length, cache.seconds.length]).toEqual([0, 0, 0]);
  });

  it('asks the database once for a player and a day, and a game switched off since is 0 at once', async () => {
    await on('money-drop', 'countdown');
    for (let i = 0; i < 3; i += 1) expect(await ask()).toEqual({ country: 'uk', games: { ...NOTHING.games, moneyDrop: 1 } });
    expect(db.today).toHaveBeenCalledTimes(1);
    // The shared cache writes a key it cannot read into the log: it says nothing of the player.
    expect([...cache.kept.keys()]).toEqual(['local-content:open:v1:uk', expect.stringMatching(/^local-content:me:v1:[0-9a-f]{32}$/)]);
    expect(cache.seconds).toEqual([60, 600]);
    await on('countdown');
    expect((await ask()).games.moneyDrop).toBe(0);
  });

  it('a guest and a player of another country cost no question to the database', async () => {
    await on('money-drop');
    auth.user = undefined;
    expect(await ask()).toEqual(NOTHING);
    auth.user = { id: 'orvel', country: 'ES' };
    expect(await ask()).toEqual(NOTHING);
    expect([db.today.mock.calls.length, db.open.mock.calls.length, cache.seconds.length]).toEqual([0, 0, 0]);
  });

  it('whatever hangs, the home page has its answer after two seconds, and it says nothing', async () => {
    await on('money-drop');
    db.open.mockReset().mockImplementation(() => new Promise(() => undefined));
    const started = performance.now();
    expect(await Promise.all([ask(), ask()])).toEqual([NOTHING, NOTHING]);
    expect(performance.now() - started).toBeLessThan(2_600);
    expect(db.open).toHaveBeenCalledTimes(1);
  });

  it('what stands open for a country is asked once for all its players, also when that fails', async () => {
    await on('money-drop');
    for (const id of ['a', 'b', 'c']) { auth.user = { id, country: 'GB' }; expect((await ask()).games.moneyDrop).toBe(1); }
    expect([db.open.mock.calls.length, db.today.mock.calls.length]).toEqual([1, 3]);
    forgetLocalSwitch(); cache.kept.clear(); await on('money-drop');
    db.open.mockReset().mockRejectedValue(new Error('gone'));
    for (const id of ['d', 'e', 'f']) { auth.user = { id, country: 'GB' }; expect(await ask()).toEqual(NOTHING); }
    expect([db.open.mock.calls.length, db.today.mock.calls.length]).toEqual([1, 3]);
  });

  it('when it cannot be read there is nothing, nobody asks again for a minute, and the log says nothing of the player', async () => {
    const { logger } = await import('../../src/core/logger.js');
    const said = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);
    vi.useFakeTimers({ toFake: ['Date'] });
    await on('money-drop');
    db.today.mockRejectedValue(new Error('gone'));
    for (let i = 0; i < 3; i += 1) expect(await ask()).toEqual(NOTHING);
    expect(db.today).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(said.mock.calls)).not.toMatch(/tarn|GB|uk/);
    db.today.mockResolvedValue([{ game: 'moneyDrop', places: 1 }]);
    vi.setSystemTime(Date.now() + 61_000);
    await on('money-drop');
    expect((await ask()).games.moneyDrop).toBe(1);
    said.mockRestore();
  });
});
