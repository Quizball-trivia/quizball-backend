import type { Request, Response } from 'express';
import { beforeEach, expect, it, vi } from 'vitest';
import { sql } from '../../src/db/index.js';
import { footballGridTypeaheadController, resetFootballGridTypeaheadCache } from '../../src/modules/football-grid/football-grid-typeahead.controller.js';

vi.mock('../../src/db/index.js', () => ({ sql: vi.fn() }));
// Another fingerprint each time unless a test says otherwise: the names are read again.
const roster = vi.hoisted(() => { let reads = 0; return { fingerprint: async () => `f${reads += 1}` }; });
vi.mock('../../src/modules/football-grid/football-grid-roster.repo.js', async () => {
  const { sql } = await import('../../src/db/index.js');
  return { footballGridRosterRepo: { published: () => (sql as unknown as () => unknown)(), fingerprint: () => roster.fingerprint() } };
});
vi.mock('../../src/modules/football-grid/football-grid-eligibility.repo.js', () => ({
  footballGridEligibilityRepo: { getUsableRosterPlayers: async () => [] },
}));

const query = sql as unknown as ReturnType<typeof vi.fn>;
const row = { id: '1', name_en: 'Ali', name_ar: 'علي', release_id: 'r', release_key: 'k' };

async function request() {
  const response = { json: vi.fn(), setHeader: vi.fn() };
  await footballGridTypeaheadController.getPlayers({ headers: {} } as Request, response as unknown as Response);
  return response.json.mock.calls[0][0];
}

beforeEach(() => {
  resetFootballGridTypeaheadCache();
  query.mockReset().mockResolvedValue([row]);
});

it('loads an expired roster once for concurrent callers and retries after failure', async () => {
  query.mockRejectedValueOnce(new Error('busy'));
  await expect(request()).rejects.toThrow('busy');
  const results = await Promise.all(Array.from({ length: 10 }, request));
  expect(results.every(r => r.players[0].nameAr === 'علي')).toBe(true);
  expect(query).toHaveBeenCalledTimes(2);
});

it('a load started before an admin rename cannot repopulate the cache', async () => {
  let finish!: (rows: typeof row[]) => void;
  query.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const old = request();
  resetFootballGridTypeaheadCache();
  query.mockResolvedValue([{ ...row, name_en: 'Edited' }]);
  expect((await request()).players[0].nameEn).toBe('Edited');
  finish([row]);
  await old;
  expect((await request()).players[0].nameEn).toBe('Edited');
});
