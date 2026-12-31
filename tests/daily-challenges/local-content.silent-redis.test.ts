import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

// The real cache over a Redis that takes every word and never answers.
const never = vi.hoisted(() => () => new Promise<never>(() => undefined));
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => ({ isOpen: true, get: never, set: never, del: never, eval: never }) }));
vi.mock('../../src/http/middleware/auth.js', () => ({ optionalAuthMiddleware: (req: { user?: unknown }, _res: unknown, next: () => void) => { req.user = { id: 'tarn', country: 'GB' }; next(); } }));
vi.mock('../../src/db/index.js', () => ({
  sql: Object.assign(async () => [{ key: 'local-content.on', value: true }, { key: 'local-content.market.uk.on', value: true }, { key: 'local-content.places.money-drop', value: 1 }], { json: (x: unknown) => x }),
  withStatementTimeout: (run: (tx: unknown) => unknown) => run(async (q: TemplateStringsArray) => (q.join('').includes('local_open_now') ? [{ game: 'moneyDrop', places: 1, soft: ['a'], hard: [] }] : [{ game: 'moneyDrop', places: 1 }])),
}));
const { localContentRoutes } = await import('../../src/http/routes/local-content.routes.js');
const { readLocalSwitch } = await import('../../src/modules/daily-challenges/local-questions.js');

describe('GET /api/v1/local-content/me while Redis hangs', () => {
  it('answers in time, with the true number from the database, and from memory the next time', async () => {
    await readLocalSwitch();
    const app = express().use('/api/v1/local-content', localContentRoutes);
    for (const most of [2_000, 200]) {
      const started = performance.now();
      const res = await request(app).get('/api/v1/local-content/me');
      expect(res.body).toEqual({ country: 'uk', games: { moneyDrop: 1, careerPath: 0, missingXi: 0, countdown: 0 } });
      expect(performance.now() - started).toBeLessThan(most);
    }
  });
});
