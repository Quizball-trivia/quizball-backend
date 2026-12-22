import 'express-async-errors';
import express from 'express';
import request from 'supertest';
import { afterEach, expect, it, vi } from 'vitest';
import { footballGridRoutes } from '../../src/http/routes/football-grid.routes.js';
import { errorHandler } from '../../src/http/middleware/error-handler.js';
import { checkGuestSearch } from '../../scripts/grid-guest-search.mjs';

vi.mock('../../src/modules/football-grid/football-grid-typeahead.controller.js', () => ({
  footballGridTypeaheadController: {
    getPlayers: vi.fn(),
    suggest: (_req: express.Request, res: express.Response) => res.json({ items: [] }),
  },
}));

it('allows guest searches but still protects personal leaderboard data', async () => {
  const app = express();
  app.use('/api/v1/football-grid', footballGridRoutes);
  app.use(errorHandler);
  await request(app).get('/api/v1/football-grid/suggest?q=mes&locale=en').expect(200, { items: [] });
  await request(app).get('/api/v1/football-grid/leaderboard/me').expect(401);
});

const sha = 'a'.repeat(40);
const ready = {
  context: 'Quizball - quizball-backend', creator: { login: 'railway-app[bot]' },
  state: 'success', description: 'Success - api-staging.quizball.io',
  target_url: 'https://railway.com/project/example?id=deploy&environmentId=8eb31d59-ff31-4fee-9468-a747b8d29de4',
};
const production = {
  ...ready, description: 'Success - api.quizball.io',
  target_url: 'https://railway.com/project/example?id=deploy&environmentId=94f8b811-f383-4782-ad10-bfed29316dc5',
};
const head = { object: { sha } };
const item = { id: 'one', nameEn: 'Test Player' };
afterEach(() => { vi.unstubAllGlobals(); });

it('waits through unrelated success and redeployment, then searches once without credentials', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ items: [item] }));
  vi.stubGlobal('fetch', fetch);
  const api = vi.fn()
    .mockReturnValueOnce([production]).mockReturnValueOnce(head)
    .mockReturnValueOnce([{ ...ready, state: 'pending' }, ready]).mockReturnValueOnce(head)
    .mockReturnValueOnce([ready]).mockReturnValueOnce(head);
  const wait = vi.fn(async () => { expect(fetch).not.toHaveBeenCalled(); });
  await checkGuestSearch('staging', sha, api, wait);
  expect(wait).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith('https://api-staging.quizball.io/api/v1/football-grid/suggest?q=mes&locale=en',
    expect.objectContaining({ credentials: 'omit', redirect: 'error' }));
});

it('never probes a superseded or failed deployment', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const api = vi.fn().mockReturnValueOnce([ready]).mockReturnValueOnce({ object: { sha: 'other' } })
    .mockReturnValueOnce([{ ...ready, state: 'failure' }]).mockReturnValueOnce(head);
  await checkGuestSearch('staging', sha, api);
  await expect(checkGuestSearch('staging', sha, api)).rejects.toThrow(/failure/);
  expect(fetch).not.toHaveBeenCalled();
});

it.each([401, 200])('fails without retrying HTTP %i with no suggestions', async status => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ items: [] }, { status }));
  vi.stubGlobal('fetch', fetch);
  const api = vi.fn().mockReturnValueOnce([ready]).mockReturnValueOnce(head);
  await expect(checkGuestSearch('staging', sha, api)).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('finds the main deployment even when staging reported success on the same SHA later', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ items: [item] }));
  vi.stubGlobal('fetch', fetch);
  const api = vi.fn().mockReturnValueOnce([ready, production]).mockReturnValueOnce(head);
  await checkGuestSearch('main', sha, api);
  expect(fetch).toHaveBeenCalledWith('https://api.quizball.io/api/v1/football-grid/suggest?q=mes&locale=en',
    expect.objectContaining({ credentials: 'omit' }));
});

it.each(['pending', 'failure', 'error'])('ignores %s in the other environment for either branch', async state => {
  const fetch = vi.fn().mockImplementation(async () => Response.json({ items: [item] }));
  vi.stubGlobal('fetch', fetch);
  const wait = vi.fn(async () => { throw new Error('Unexpected wait'); });
  for (const [branch, target, other] of [
    ['staging', ready, production],
    ['main', production, ready],
  ] as const) {
    const api = vi.fn().mockReturnValueOnce([{ ...other, state, description: 'Deploying' }, target])
      .mockReturnValueOnce(head);
    await checkGuestSearch(branch, sha, api, wait);
  }
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(wait).not.toHaveBeenCalled();
});
