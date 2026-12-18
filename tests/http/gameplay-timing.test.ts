import express from 'express';
import request from 'supertest';
import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { markGameplay, runWithRequestContext } from '../../src/core/request-context.js';
import { DbAdmissionController } from '../../src/db/admission.js';
import { requestIdMiddleware } from '../../src/http/middleware/request-id.js';
import { gameplayParsed, observeGameplay } from '../../src/http/middleware/gameplay-timing.js';

const info = vi.hoisted(() => vi.fn());
vi.mock('../../src/core/logger.js', () => ({ logger: { info } }));

afterEach(() => {
  vi.restoreAllMocks();
  info.mockReset();
});

it('isolates concurrent requests through body parsing and DB work without logging payloads', async () => {
  const app = express();
  const gate = new DbAdmissionController(1, 2, 5000);
  app.use(requestIdMiddleware, observeGameplay, express.json(), gameplayParsed);
  app.post('*', async (req, res) => {
    markGameplay('move');
    await gate.run(async () => {
      if (req.path.includes('spin')) markGameplay('cold');
      await new Promise(resolve => setTimeout(resolve, 420));
      markGameplay('saved');
    });
    res.json({ ok: true });
  });
  await Promise.all(['draft/play/free/spin', 'buscaminas/next'].map(path =>
    request(app).post('/api/v1/' + path + '?q=secret').set('x-request-id', 'secret')
      .set('x-railway-request-id', 'edge-123456789').send({ runId: 'secret' }).expect(200)));
  expect(info).toHaveBeenCalledTimes(2);
  const rows = info.mock.calls.map(([row]) => row);
  expect(JSON.stringify(rows)).not.toContain('secret');
  expect(rows.find(r => r.operation === 'buscaminas/next').offsets.cold).toBeUndefined();
  expect(rows.find(r => r.operation === 'draft/play/free/spin').offsets.cold).toBeDefined();
  expect(Math.max(...rows.map(r => r.offsets.maxQueueMs))).toBeGreaterThan(250);
  for (const r of rows) {
    expect(r.edgeId).toBe('edge-123456789');
    expect(r.offsets.parsed).toBeGreaterThanOrEqual(r.offsets.bodyEnd);
    expect(r.offsets.maxSlotMs).toBeGreaterThan(350);
    expect(r.elapsedMs).toBeGreaterThanOrEqual(r.offsets.saved);
  }
});

function simulate(ms: number, path = '/api/v1/tenable/answer') {
  let now = 100000;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const req = Object.assign(new EventEmitter(), { path, method: 'POST', get: () => 'secret invalid' });
  const res = Object.assign(new EventEmitter(), { writableFinished: false });
  runWithRequestContext({ requestId: 'secret' }, () => {
    observeGameplay(req as never, res as never, () => {
      now += ms;
      res.emit('close');
      res.emit('finish');
    });
  });
}

it('ignores fast requests and unknown paths, records a cancelled request only once', () => {
  simulate(10);
  simulate(5000, '/api/v1/tenable/private-id');
  expect(info).not.toHaveBeenCalled();
  simulate(450);
  expect(info).toHaveBeenCalledTimes(1);
  expect(info.mock.calls[0][0]).toMatchObject({ aborted: true, elapsedMs: 450, edgeId: undefined });
});

it('names only known partner starts without private path segments', () => {
  simulate(450, '/partner/v1/games/quiz-board/start');
  simulate(450, '/partner/v1/games/card-detective/start');
  simulate(450, '/partner/v1/games/fake-fact/start');
  simulate(450, '/partner/v1/games/quiz-board/secret/start');
  expect(info.mock.calls.map(([row]) => row.operation)).toEqual([
    'partner/quiz-board/start', 'partner/card-detective/start', 'partner/fake-fact/start', 'partner-game',
  ]);
  expect(JSON.stringify(info.mock.calls)).not.toContain('secret');
});

it('attributes only the known Missing XI route', () => {
  simulate(450, '/api/v1/daily-challenges/missingXi/session');
  simulate(450, '/api/v1/daily-challenges/private/session');
  expect(info.mock.calls.map(([row]) => row.operation)).toEqual(['daily-session/missingXi']);
});

it('bounds logging separately for severe delays and survives a logger failure', () => {
  info.mockImplementationOnce(() => { throw new Error('logger down'); });
  for (let i = 0; i < 60; i++) simulate(500);
  expect(info.mock.calls.length).toBeLessThanOrEqual(30);
  simulate(5000);
  expect(info.mock.calls.at(-1)?.[0].elapsedMs).toBe(5000);
});
