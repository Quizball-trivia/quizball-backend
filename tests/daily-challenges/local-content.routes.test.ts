import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ user: undefined as { id: string; country: string } | undefined, asked: 0 }));
const db = vi.hoisted(() => ({ policies: [] as Array<{ key: string; value: unknown }>, today: vi.fn() }));
const cache = vi.hoisted(() => ({ kept: new Map<string, unknown>(), seconds: [] as number[] }));

vi.mock('../../src/http/middleware/auth.js', () => ({ optionalAuthMiddleware: (req: { user?: unknown }, _res: unknown, next: () => void) => { auth.asked += 1; req.user = auth.user; next(); } }));
vi.mock('../../src/db/index.js', () => ({ sql: async () => db.policies, withStatementTimeout: (run: (tx: unknown) => unknown) => run(() => db.today()) }));
vi.mock('../../src/core/json-cache.js', () => ({ getOrLoadJson: async (key: string, seconds: number, load: () => Promise<unknown>) => { cache.seconds.push(seconds); if (!cache.kept.has(key)) cache.kept.set(key, await load()); return cache.kept.get(key); } }));

const { localContentRoutes } = await import('../../src/http/routes/local-content.routes.js');
const { forgetLocalSwitch, readLocalSwitch } = await import('../../src/modules/daily-challenges/local-questions.js');

const NOTHING = { country: null, games: { moneyDrop: 0, careerPath: 0, missingXi: 0, countdown: 0 } };
const app = express().use('/api/v1/local-content', localContentRoutes);
const ask = async () => { const res = await request(app).get('/api/v1/local-content/me'); expect(res.status).toBe(200); expect(res.headers['cache-control']).toBe('private, no-store'); return res.body; };
const on = async (...games: string[]) => { db.policies = [{ key: 'local-content.on', value: true }, { key: 'local-content.market.uk.on', value: true }, ...games.map((g) => ({ key: `local-content.places.${g}`, value: 1 }))]; await readLocalSwitch(); };

describe('GET /api/v1/local-content/me', () => {
  beforeEach(() => {
    auth.user = { id: 'tarn', country: 'GB' }; auth.asked = 0; cache.kept.clear(); cache.seconds = [];
    db.today.mockReset().mockResolvedValue([{ country: 'uk', game: 'moneyDrop', places: 1 }, { country: 'uk', game: 'countdown', places: 0 }]);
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
    expect([...cache.kept.keys()]).toEqual([`local-content:me:v1:tarn:GB:${new Date().toISOString().slice(0, 10)}`]);
    await on('countdown');
    expect((await ask()).games.moneyDrop).toBe(0);
  });

  it('a guest and a player of another country cost no question to the database', async () => {
    await on('money-drop');
    auth.user = undefined;
    expect(await ask()).toEqual(NOTHING);
    auth.user = { id: 'orvel', country: 'ES' };
    expect(await ask()).toEqual(NOTHING);
    expect([db.today.mock.calls.length, cache.seconds.length]).toEqual([0, 0]);
  });

  it('when it cannot be read there is nothing, and that is not kept', async () => {
    await on('money-drop');
    db.today.mockRejectedValueOnce(new Error('gone'));
    expect(await ask()).toEqual(NOTHING);
    expect((await ask()).games.moneyDrop).toBe(1);
  });
});
