import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import type { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const userId = '6f0c2a52-93a5-4c7e-8f0e-1d2b3c4d5e6f';
vi.mock('../../src/core/geo.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/core/geo.js')>()), detectCountryFromRequest: vi.fn(async () => null) }));
vi.mock('../../src/http/middleware/auth.js', async (importOriginal) => {
  const signIn = (req: Request, _res: Response, next: NextFunction) => { if (req.headers.authorization) (req as { user?: unknown }).user = { id: userId, role: 'user' }; next(); };
  return { ...(await importOriginal<typeof import('../../src/http/middleware/auth.js')>()), authMiddleware: signIn, optionalAuthMiddleware: signIn };
});
const { config } = await import('../../src/core/config.js');
const { createApp } = await import('../../src/app.js');
const { gameReportsService } = await import('../../src/modules/game-reports/game-reports.service.js');
const { playerReports } = await import('../../src/modules/harness/harness.player-reports.js');

const body = { game: 'pistas', place: 'daily', context: '2027-03-02', round: 0, kind: 'question_wrong', locale: 'ar' };

// One server on 127.0.0.1 only: on every address, another test run on the same port could answer in its place.
let app: Server;
beforeAll(async () => { app = createApp().listen(0, '127.0.0.1'); await new Promise((done) => { app.once('listening', done); }); });
afterAll(async () => { await new Promise((done) => { app.close(done); }); });

describe('sending a report', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const send = (b: object, signedIn = true) => { const r = request(app).post('/api/v1/reports').set('x-quizball-platform', 'web'); return (signedIn ? r.set('Authorization', 'Bearer t') : r).send(b); };

  it('answers the same whether or not it was kept', async () => {
    const file = vi.spyOn(gameReportsService, 'file').mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const [kept, dropped] = [await send(body), await send(body)];
    expect([kept.status, dropped.status]).toEqual([204, 204]);
    expect([kept.text, dropped.text]).toEqual(['', '']);
    expect(file).toHaveBeenCalledWith(body, { kind: 'member', userId }, 'web');
  });

  it('needs a player and a readable report', async () => {
    const file = vi.spyOn(gameReportsService, 'file').mockResolvedValue(true);
    expect((await send(body, false)).status).toBe(401);
    expect((await send({ ...body, kind: 'rude' })).status).toBeGreaterThanOrEqual(400);
    expect(file).not.toHaveBeenCalled();
  });
});

describe('the answers the check fetches', () => {
  const before = config.HQ_MACHINE_TOKENS_SHA256;
  const hash = (token: string) => createHash('sha256').update(token).digest('hex');
  beforeEach(() => {
    (config as { HQ_MACHINE_TOKENS_SHA256?: string }).HQ_MACHINE_TOKENS_SHA256 = `facts=${hash('facts-token')},desk=${hash('desk-token')}`;
    vi.spyOn(playerReports, 'answers').mockResolvedValue({ answers: [] });
    vi.spyOn(playerReports, 'answersRead').mockResolvedValue({ read: 1 });
  });
  afterEach(() => { (config as { HQ_MACHINE_TOKENS_SHA256?: string }).HQ_MACHINE_TOKENS_SHA256 = before; vi.restoreAllMocks(); });

  it('go to the computer the check runs on only', async () => {
    const get = (token: string) => request(app).get('/api/v1/agent/makers/reported-answers?limit=5').set('Authorization', `Bearer ${token}`);
    expect([(await get('facts-token')).status, (await get('desk-token')).status, (await get('nobody')).status]).toEqual([200, 403, 401]);
    const read = (token: string, ids: string[]) => request(app).post('/api/v1/agent/makers/reported-answers/read').set('Authorization', `Bearer ${token}`).send({ ids });
    expect([(await read('facts-token', [userId])).status, (await read('desk-token', [userId])).status]).toEqual([200, 403]);
    expect((await read('facts-token', ['x'])).status).toBeGreaterThanOrEqual(400);
    expect(playerReports.answers).toHaveBeenCalledWith(5);
  });
});
