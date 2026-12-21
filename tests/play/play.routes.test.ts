import 'express-async-errors';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import request from 'supertest';
import express from 'express';
import { requestIdMiddleware, errorHandler } from '../../src/http/middleware/index.js';
import { closeServer, listenOnLoopback } from '../http/loopback-server.js';
import '../setup.js';

const auth = vi.hoisted(() => ({ user: null as null | { id: string; role: string; is_guest?: boolean } }));

// Token verification is faked; the real account-mismatch guard runs as in authMiddleware.
vi.mock('../../src/http/middleware/auth.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/http/middleware/auth.js')>();
  return {
    ...real,
    authMiddleware: vi.fn((req, res, next) => {
      if (!auth.user) {
        res.status(401).json({ code: 'UNAUTHORIZED' });
        return;
      }
      req.user = auth.user;
      try {
        real.assertExpectedUser(req);
      } catch (error) {
        next(error);
        return;
      }
      next();
    }),
    optionalAuthMiddleware: vi.fn((_req, _res, next) => next()),
  };
});

vi.mock('../../src/modules/play/play.service.js', () => ({
  playService: { favourites: vi.fn(), saveFavourites: vi.fn(), doneToday: vi.fn() },
}));
vi.mock('../../src/modules/play/play.history.service.js', () => ({ gameHistory: vi.fn() }));

const { config } = await import('../../src/core/config.js');
const { authMiddleware } = await import('../../src/http/middleware/auth.js');
const { playRoutes } = await import('../../src/modules/play/play.routes.js');
const { playService } = await import('../../src/modules/play/play.service.js');
const { gameHistory } = await import('../../src/modules/play/play.history.service.js');

describe('Play routes', () => {
  // A loopback listener, not request(app): see listenOnLoopback (a stray 404 in a full run came from another app).
  let app: Server;
  beforeAll(async () => {
    const server = express();
    server.use(express.json());
    server.use(requestIdMiddleware);
    server.use('/api/v1/play', playRoutes);
    server.use(errorHandler);
    app = await listenOnLoopback(server);
  });
  beforeEach(() => {
    vi.clearAllMocks();
    config.SEASON3_PLAY_ENABLED = true;
    auth.user = { id: 'member-1', role: 'user' };
  });
  afterAll(async () => {
    config.SEASON3_PLAY_ENABLED = false;
    await closeServer(app);
  });

  it('switched off: all three routes answer 404 feature_disabled before sign-in, validation or the database', async () => {
    config.SEASON3_PLAY_ENABLED = false;
    auth.user = null;
    const responses = [
      await request(app).get('/api/v1/play/favourites'),
      await request(app).put('/api/v1/play/favourites').send({ games: ['not-a-game', 'not-a-game'] }),
      await request(app).get('/api/v1/play/done-today'),
    ];
    expect(responses.map((response) => response.status)).toEqual([404, 404, 404]);
    expect(responses.map((response) => response.body.code)).toEqual(['feature_disabled', 'feature_disabled', 'feature_disabled']);
    expect(authMiddleware).not.toHaveBeenCalled();
    expect(playService.favourites).not.toHaveBeenCalled();
    expect(playService.saveFavourites).not.toHaveBeenCalled();
    expect(playService.doneToday).not.toHaveBeenCalled();
  });

  it('needs a signed-in caller', async () => {
    auth.user = null;
    expect((await request(app).get('/api/v1/play/favourites')).status).toBe(401);
    expect((await request(app).put('/api/v1/play/favourites').send({ games: [] })).status).toBe(401);
    expect((await request(app).get('/api/v1/play/done-today')).status).toBe(401);
    expect(playService.favourites).not.toHaveBeenCalled();
  });

  it('another account signed in (X-Expected-User): 409 account_mismatch on every route, nothing runs', async () => {
    const other = { 'X-Expected-User': 'someone-else' };
    const responses = [
      await request(app).get('/api/v1/play/favourites').set(other),
      await request(app).put('/api/v1/play/favourites').set(other).send({ games: ['minuto'] }),
      await request(app).get('/api/v1/play/done-today').set(other),
    ];
    expect(responses.map((response) => response.status)).toEqual([409, 409, 409]);
    expect(responses.map((response) => response.body.code)).toEqual(['account_mismatch', 'account_mismatch', 'account_mismatch']);
    expect(playService.favourites).not.toHaveBeenCalled();
    expect(playService.saveFavourites).not.toHaveBeenCalled();
    expect(playService.doneToday).not.toHaveBeenCalled();
    expect((await request(app).get('/api/v1/play/done-today').set({ 'X-Expected-User': 'MEMBER-1' })).status).not.toBe(409);
  });

  it('refuses guest accounts (their favourites stay in the browser)', async () => {
    auth.user = { id: 'guest-1', role: 'user', is_guest: true };
    const responses = [
      await request(app).get('/api/v1/play/favourites'),
      await request(app).put('/api/v1/play/favourites').send({ games: ['minuto'] }),
      await request(app).get('/api/v1/play/done-today'),
    ];
    expect(responses.map((response) => response.status)).toEqual([403, 403, 403]);
    expect(playService.saveFavourites).not.toHaveBeenCalled();
  });

  it("GET /favourites returns the caller's list, uncached", async () => {
    (playService.favourites as Mock).mockResolvedValue({ games: ['minuto'], updatedAt: '2026-12-04T10:00:00.000Z' });
    const response = await request(app).get('/api/v1/play/favourites');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ games: ['minuto'], updatedAt: '2026-12-04T10:00:00.000Z' });
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(playService.favourites).toHaveBeenCalledWith('member-1');
  });

  it('PUT /favourites saves a valid list for the caller', async () => {
    (playService.saveFavourites as Mock).mockResolvedValue({ games: ['pistas', 'match'], updatedAt: '2026-12-04T10:00:00.000Z' });
    const response = await request(app).put('/api/v1/play/favourites').send({ games: ['pistas', 'match'] });
    expect(response.status).toBe(200);
    expect(playService.saveFavourites).toHaveBeenCalledWith('member-1', ['pistas', 'match'], { onlyIfNew: undefined });
  });

  it('PUT /favourites passes a one-time import through', async () => {
    (playService.saveFavourites as Mock).mockResolvedValue({ games: ['pistas'], updatedAt: '2026-12-04T10:00:00.000Z' });
    await request(app).put('/api/v1/play/favourites').send({ games: ['pistas'], onlyIfNew: true });
    expect(playService.saveFavourites).toHaveBeenCalledWith('member-1', ['pistas'], { onlyIfNew: true });
  });

  it.each([
    ['an unknown game', { games: ['minuto', 'not-a-game'] }],
    ['a hidden game (Football Chess, off by default)', { games: ['minuto', 'football-chess'] }],
    ['a duplicate', { games: ['minuto', 'minuto'] }],
    ['more than 30', { games: Array.from({ length: 31 }, () => 'minuto') }],
    ['a missing list', {}],
    ['a non-string', { games: [7] }],
  ])('PUT /favourites refuses %s with 422', async (_label, body) => {
    const response = await request(app).put('/api/v1/play/favourites').send(body);
    expect(response.status).toBe(422);
    expect(response.body.code).toBe('VALIDATION_ERROR');
    expect(playService.saveFavourites).not.toHaveBeenCalled();
  });

  it('PUT /favourites accepts an empty list (unpin everything)', async () => {
    (playService.saveFavourites as Mock).mockResolvedValue({ games: [], updatedAt: '2026-12-04T10:00:00.000Z' });
    expect((await request(app).put('/api/v1/play/favourites').send({ games: [] })).status).toBe(200);
  });

  it('GET /done-today returns the day and the finished games', async () => {
    (playService.doneToday as Mock).mockResolvedValue({ day: '2026-12-04', games: ['minuto'] });
    const response = await request(app).get('/api/v1/play/done-today');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ day: '2026-12-04', games: ['minuto'] });
    expect(playService.doneToday).toHaveBeenCalledWith('member-1');
  });

  describe('GET /history/:game', () => {
    it("returns the caller's record in that game, uncached", async () => {
      const record = { game: 'minuto', supports: ['solo'], modes: ['solo'], stat: null, solo: null, online: null, friends: null, capped: [] };
      (gameHistory as Mock).mockResolvedValue(record);
      const response = await request(app).get('/api/v1/play/history/minuto');
      expect(response.status).toBe(200);
      expect(response.body).toEqual(record);
      expect(response.headers['cache-control']).toBe('private, no-store');
      expect(gameHistory).toHaveBeenCalledWith('member-1', 'minuto');
    });

    it('refuses a malformed game before the database', async () => {
      const response = await request(app).get('/api/v1/play/history/' + encodeURIComponent("x'; drop"));
      expect(response.status).toBe(422);
      expect(gameHistory).not.toHaveBeenCalled();
    });

    it('needs a member (signed in, not a guest), and is switched off with the Play page', async () => {
      auth.user = null;
      expect((await request(app).get('/api/v1/play/history/minuto')).status).toBe(401);
      auth.user = { id: 'guest-1', role: 'user', is_guest: true };
      expect((await request(app).get('/api/v1/play/history/minuto')).status).toBe(403);
      config.SEASON3_PLAY_ENABLED = false;
      const off = await request(app).get('/api/v1/play/history/minuto');
      expect(off.status).toBe(404);
      expect(off.body.code).toBe('feature_disabled');
      expect(gameHistory).not.toHaveBeenCalled();
    });
  });
});
