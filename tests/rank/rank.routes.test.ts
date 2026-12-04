import 'express-async-errors';
import type { Server } from 'node:http';
import express from 'express';
import request from 'supertest';
import { OpenAPIRegistry, OpenApiGeneratorV3 } from '@asteasolutions/zod-to-openapi';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NotFoundError } from '../../src/core/errors.js';
import { MEMBER, MEMBER_ID, OTHER_ACCOUNT } from '../http/fake-auth.js';
import { closeServer, listenOnLoopback } from '../http/loopback-server.js';

const { userGameStandings } = vi.hoisted(() => ({ userGameStandings: vi.fn() }));
vi.mock('../../src/modules/rank/rank.profile.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/modules/rank/rank.profile.js')>()),
  userGameStandings,
}));
vi.mock('../../src/http/middleware/auth.js', async (orig) => {
  const real = await orig<typeof import('../../src/http/middleware/auth.js')>();
  return { ...real, ...(await import('../http/fake-auth.js')).fakeAuth(real) };
});
const { rankRoutes } = await import('../../src/http/routes/rank.routes.js');
const { errorHandler } = await import('../../src/http/middleware/error-handler.js');
const { registerRankOpenApi } = await import('../../src/modules/rank/rank.openapi.js');
const { rankService } = await import('../../src/modules/rank/rank.service.js');
const { RANKED_GAMES } = await import('../../src/modules/rank/rank.games.js');

let app: Server;
beforeAll(async () => {
  const server = express();
  server.use('/api/v1/rank', rankRoutes);
  server.use(errorHandler);
  app = await listenOnLoopback(server);
});
afterAll(() => closeServer(app));

const target = '22222222-2222-4222-8222-222222222222';
const path = `/api/v1/rank/users/${target}/games`;

beforeEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe('GET /api/v1/rank/users/:id/games', () => {
  it('requires a signed-in caller before reading anything', async () => {
    expect((await request(app).get(path)).status).toBe(401);
    expect(userGameStandings).not.toHaveBeenCalled();
  });

  it('refuses a malformed id or season before reading anything (validation error)', async () => {
    const bad = await request(app).get('/api/v1/rank/users/not-a-uuid/games').set(MEMBER);
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('VALIDATION_ERROR');
    expect((await request(app).get(`${path}?season=0`).set(MEMBER)).status).toBe(422);
    expect((await request(app).get(`${path}?season=abc`).set(MEMBER)).status).toBe(422);
    expect(userGameStandings).not.toHaveBeenCalled();
  });

  it('reads as the caller, passes the season, never cached', async () => {
    const body = { visibility: 'everyone', visible: true, season: 3, games: [] };
    userGameStandings.mockResolvedValue(body);
    const res = await request(app).get(path).set(MEMBER);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(body);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(userGameStandings).toHaveBeenCalledWith(MEMBER_ID, target, undefined);
    await request(app).get(`${path}?season=2`).set(MEMBER);
    expect(userGameStandings).toHaveBeenLastCalledWith(MEMBER_ID, target, 2);
  });

  it('a player the caller may not see is not found', async () => {
    userGameStandings.mockRejectedValue(new NotFoundError('User not found'));
    expect((await request(app).get(path).set(MEMBER)).status).toBe(404);
  });

  it('is described in the module OpenAPI entry', () => {
    const registry = new OpenAPIRegistry();
    registerRankOpenApi(registry);
    const doc = new OpenApiGeneratorV3(registry.definitions).generateDocument({ openapi: '3.0.0', info: { title: 't', version: '1' } });
    const op = doc.paths['/api/v1/rank/users/{id}/games']?.get;
    expect(op?.parameters?.map((p) => ('name' in p ? p.name : null)).sort()).toEqual(['id', 'season']);
    expect(Object.keys(op?.responses ?? {})).toEqual(expect.arrayContaining(['200', '401', '403', '404', '422']));
    expect((doc.components?.schemas?.UserGamesResponse as { required?: string[] }).required).toContain('viewerId');
  });
});

describe('the per-game rank reads (/state, boards, /me)', () => {
  const game = Object.keys(RANKED_GAMES)[0]!;
  const board = { season: 3, bands: [], entries: [] };

  it('the signed-in reads need a caller; the board and /state are public', async () => {
    const boardSpy = vi.spyOn(rankService, 'board').mockResolvedValue(board as never);
    vi.spyOn(rankService, 'state').mockResolvedValue({ season: null, games: [], placementGames: 5 });
    const me = vi.spyOn(rankService, 'me');
    const boardMe = vi.spyOn(rankService, 'boardMe');
    expect((await request(app).get(`/api/v1/rank/games/${game}/me`)).status).toBe(401);
    expect((await request(app).get(`/api/v1/rank/games/${game}/board/me`)).status).toBe(401);
    expect(me).not.toHaveBeenCalled();
    expect(boardMe).not.toHaveBeenCalled();
    expect((await request(app).get(`/api/v1/rank/games/${game}/board`)).status).toBe(200);
    expect(boardSpy).toHaveBeenCalledWith(game, expect.objectContaining({ kind: 'global' }), 50, 0);
    expect((await request(app).get('/api/v1/rank/state')).status).toBe(200);
  });

  it('another account signed in (X-Expected-User): 409 account_mismatch on the signed-in reads; the public board ignores the session', async () => {
    const me = vi.spyOn(rankService, 'me');
    for (const path of [`/api/v1/rank/games/${game}/me`, `/api/v1/rank/games/${game}/board/me`, `/api/v1/rank/users/${target}/games`]) {
      const res = await request(app).get(path).set(OTHER_ACCOUNT);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('account_mismatch');
    }
    expect(me).not.toHaveBeenCalled();
    expect(userGameStandings).not.toHaveBeenCalled();
    vi.spyOn(rankService, 'board').mockResolvedValue(board as never);
    expect((await request(app).get(`/api/v1/rank/games/${game}/board`).set(OTHER_ACCOUNT)).status).toBe(200);
  });

  it('refuses an unknown game and a bad board query before reading anything', async () => {
    const boardSpy = vi.spyOn(rankService, 'board');
    const me = vi.spyOn(rankService, 'me');
    for (const path of ['/api/v1/rank/games/not_a_game/board', '/api/v1/rank/games/X!/board', `/api/v1/rank/games/${game}/board?limit=101`, `/api/v1/rank/games/${game}/board?offset=-1`, `/api/v1/rank/games/${game}/board?scope=planet`, `/api/v1/rank/games/${game}/board?country=GEO`]) {
      expect((await request(app).get(path)).status, path).toBe(422);
    }
    expect((await request(app).get('/api/v1/rank/games/not_a_game/me').set(MEMBER)).status).toBe(422);
    expect((await request(app).get('/api/v1/rank/games/not_a_game/board/me').set(MEMBER)).status).toBe(422);
    expect(boardSpy).not.toHaveBeenCalled();
    expect(me).not.toHaveBeenCalled();
  });

  it('GET /state: the release state, publicly cached for 30 s', async () => {
    vi.spyOn(rankService, 'state').mockResolvedValue({ season: { number: 3 }, games: [game], placementGames: 5 });
    const res = await request(app).get('/api/v1/rank/state');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ season: { number: 3 }, games: [game], placementGames: 5 });
    expect(res.headers['cache-control']).toBe('public, max-age=30');
  });

  it('GET /games/:game/board: paged table, cached briefly per session', async () => {
    const spy = vi.spyOn(rankService, 'board').mockResolvedValue(board as never);
    const res = await request(app).get(`/api/v1/rank/games/${game}/board?limit=10&offset=20`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(board);
    expect(res.headers['cache-control']).toBe('private, max-age=5');
    expect(res.headers.vary).toMatch(/Authorization/);
    expect(spy).toHaveBeenCalledWith(game, expect.objectContaining({ kind: 'global' }), 10, 20);
  });

  it('GET /games/:game/me and /board/me: the caller\'s own standing, uncached', async () => {
    const standing = { game, season: 3, placed: false, userId: MEMBER_ID };
    const me = vi.spyOn(rankService, 'me').mockResolvedValue(standing as never);
    const res = await request(app).get(`/api/v1/rank/games/${game}/me`).set({ ...MEMBER, 'X-Expected-User': MEMBER_ID });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(standing);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(me).toHaveBeenCalledWith(MEMBER_ID, game);
    const boardMe = vi.spyOn(rankService, 'boardMe').mockResolvedValue(null);
    const row = await request(app).get(`/api/v1/rank/games/${game}/board/me`).set(MEMBER);
    expect(row.status).toBe(200);
    expect(row.body).toBeNull();
    expect(boardMe).toHaveBeenCalledWith(MEMBER_ID, game, expect.objectContaining({ kind: 'global' }));
  });
});
