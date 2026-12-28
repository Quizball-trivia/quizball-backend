import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const find = vi.hoisted(() => vi.fn());
const redis = vi.hoisted(() => ({ isOpen: true, isReady: true, count: 0, eval: vi.fn() }));
vi.mock('../../src/modules/lobbies/lobbies.repo.js', () => ({ lobbiesRepo: { findFriendlyRoomByInviteCode: find } }));
vi.mock('../../src/realtime/redis.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/realtime/redis.js')>()), getRedisClient: () => redis,
}));

import { lobbiesRoutes } from '../../src/http/routes/lobbies.routes.js';
import { errorHandler } from '../../src/http/middleware/error-handler.js';
import { loggedPath } from '../../src/http/logged-path.js';
import { logger } from '../../src/core/logger.js';

const app = express().use('/lobbies', lobbiesRoutes).use(errorHandler);
const room = { status: 'waiting', game_mode: 'football_grid', duel_game: null, room_game: null, host_nickname: 'Host', has_active_match: false };

describe('GET /lobbies/invite/:code', () => {
  beforeEach(() => {
    find.mockReset().mockResolvedValue(room);
    redis.count = 0;
    redis.eval.mockReset().mockImplementation(async () => (redis.count += 1));
  });

  it('tells a visitor without an account who invites them and to which game, and nothing else', async () => {
    const response = await request(app).get('/lobbies/invite/ab1234').expect(200);
    expect(find).toHaveBeenCalledWith('AB1234');
    expect(response.body).toEqual({ roomState: 'open', gameMode: 'football_grid', duelGame: null, roomGame: null, hostNickname: 'Host' });
    expect(response.headers['cache-control']).toContain('no-store');
  });

  it.each([
    [{ ...room, status: 'closed' }, 'ended'],
    [{ ...room, status: 'closed', has_active_match: true }, 'in_progress'],
    [null, 'unknown'],
  ])('says what state the room is in', async (row, roomState) => {
    find.mockResolvedValue(row);
    expect((await request(app).get('/lobbies/invite/AB1234').expect(200)).body.roomState).toBe(roomState);
  });

  it('is an unknown room when the lookup fails', async () => {
    find.mockRejectedValue(new Error('down'));
    expect((await request(app).get('/lobbies/invite/AB1234').expect(200)).body.hostNickname).toBeNull();
  });

  it('refuses a malformed code and an address that asks too often, before any lookup', async () => {
    expect((await request(app).get('/lobbies/invite/a-b')).status).toBeGreaterThanOrEqual(400);
    redis.count = 600;
    await request(app).get('/lobbies/invite/AB1234').expect(429);
    expect(find).not.toHaveBeenCalled();
  });

  it('keeps the invite code out of the logs when the request is refused', async () => {
    const warn = vi.spyOn(logger, 'warn');
    redis.count = 600;
    await request(app).get('/lobbies/invite/AB1234').expect(429);
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls.map(([fields]) => (fields as { path?: string }).path))).not.toContain('AB1234');
    expect(JSON.stringify(warn.mock.calls.map(([fields]) => (fields as { path?: string }).path))).toContain('/lobbies/invite/***');
  });

  it('masks the code in the whole address and in the part a mounted router leaves', () => {
    expect(loggedPath('/api/v1/lobbies/invite/AB1234?x=1')).toBe('/api/v1/lobbies/invite/***?x=1');
    expect(loggedPath('/invite/AB1234')).toBe('/invite/***');
    expect(loggedPath('/api/v1/lobbies/public')).toBe('/api/v1/lobbies/public');
  });
});
