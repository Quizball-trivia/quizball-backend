import 'express-async-errors';
import express from 'express';
import request from 'supertest';
import { OpenAPIRegistry, OpenApiGeneratorV3 } from '@asteasolutions/zod-to-openapi';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthenticationError, NotFoundError } from '../../src/core/errors.js';

const { userGameStandings } = vi.hoisted(() => ({ userGameStandings: vi.fn() }));
vi.mock('../../src/modules/rank/rank.profile.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/modules/rank/rank.profile.js')>()),
  userGameStandings,
}));
vi.mock('../../src/http/middleware/auth.js', () => ({
  authMiddleware: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    if (!req.headers.authorization) return next(new AuthenticationError());
    req.user = { id: '11111111-1111-4111-8111-111111111111' } as express.Request['user'];
    next();
  },
  optionalAuthMiddleware: (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
}));
const { rankRoutes } = await import('../../src/http/routes/rank.routes.js');
const { errorHandler } = await import('../../src/http/middleware/error-handler.js');
const { registerRankOpenApi } = await import('../../src/modules/rank/rank.openapi.js');

const app = express();
app.use('/api/v1/rank', rankRoutes);
app.use(errorHandler);

const target = '22222222-2222-4222-8222-222222222222';
const path = `/api/v1/rank/users/${target}/games`;

beforeEach(() => vi.clearAllMocks());

describe('GET /api/v1/rank/users/:id/games', () => {
  it('requires a signed-in caller before reading anything', async () => {
    expect((await request(app).get(path)).status).toBe(401);
    expect(userGameStandings).not.toHaveBeenCalled();
  });

  it('refuses a malformed id or season before reading anything (validation error)', async () => {
    const bad = await request(app).get('/api/v1/rank/users/not-a-uuid/games').set('Authorization', 'Bearer t');
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('VALIDATION_ERROR');
    expect((await request(app).get(`${path}?season=0`).set('Authorization', 'Bearer t')).status).toBe(422);
    expect((await request(app).get(`${path}?season=abc`).set('Authorization', 'Bearer t')).status).toBe(422);
    expect(userGameStandings).not.toHaveBeenCalled();
  });

  it('reads as the caller, passes the season, never cached', async () => {
    const body = { visibility: 'everyone', visible: true, season: 3, games: [] };
    userGameStandings.mockResolvedValue(body);
    const res = await request(app).get(path).set('Authorization', 'Bearer t');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(body);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(userGameStandings).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111', target, undefined);
    await request(app).get(`${path}?season=2`).set('Authorization', 'Bearer t');
    expect(userGameStandings).toHaveBeenLastCalledWith('11111111-1111-4111-8111-111111111111', target, 2);
  });

  it('a player the caller may not see is not found', async () => {
    userGameStandings.mockRejectedValue(new NotFoundError('User not found'));
    expect((await request(app).get(path).set('Authorization', 'Bearer t')).status).toBe(404);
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
