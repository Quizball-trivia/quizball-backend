import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../src/db/index.js', () => ({ sql: vi.fn() }));
vi.mock('../../src/modules/football-grid/football-grid-eligibility.repo.js', () => ({
  footballGridEligibilityRepo: { getUsableRosterPlayers: async () => [], getActiveVersion: vi.fn(async () => 'answers-1'), getLittleKnownPage: vi.fn(async () => []) },
}));
import { sql } from '../../src/db/index.js';
import { footballGridEligibilityRepo } from '../../src/modules/football-grid/football-grid-eligibility.repo.js';
import { footballGridTypeaheadController, loadGridRoster, resetFootballGridTypeaheadCache, warmGridRoster } from '../../src/modules/football-grid/football-grid-typeahead.controller.js';

const query = sql as unknown as ReturnType<typeof vi.fn>;
const rows = (name: string) => [{ release_id: 'a', release_key: 'v1', id: '1', name_en: name }];

beforeEach(() => {
  query.mockReset();
  resetFootballGridTypeaheadCache();
});

it('shares a pending warm-up with requests and caches the completed roster', async () => {
  query.mockResolvedValue(rows('Messi'));
  const first = loadGridRoster();
  expect(loadGridRoster()).toBe(first);
  expect((await first)?.players[0].nameEn).toBe('Messi');
  await loadGridRoster();
  expect(query).toHaveBeenCalledTimes(1);
});

it('does not publish a stale roster after an admin rename', async () => {
  let resolve!: (v: ReturnType<typeof rows>) => void;
  query.mockReturnValueOnce(new Promise((done) => { resolve = done; })).mockResolvedValue(rows('New'));
  const old = loadGridRoster();
  resetFootballGridTypeaheadCache();
  await loadGridRoster();
  resolve(rows('Old'));
  await old;
  expect((await loadGridRoster())?.players[0].nameEn).toBe('New');
});

it('retries after errors and empty rosters', async () => {
  query.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([]).mockResolvedValue(rows('Messi'));
  await expect(loadGridRoster()).rejects.toThrow('offline');
  expect(await loadGridRoster()).toBeNull();
  expect((await loadGridRoster())?.players).toHaveLength(1);
});

afterEach(() => {
  resetFootballGridTypeaheadCache();
  vi.useRealTimers();
});

it('answers from the valid roster during refresh and shares the query after expiry', async () => {
  vi.useFakeTimers();
  let resolve!: (v: ReturnType<typeof rows>) => void;
  query.mockResolvedValueOnce(rows('Old')).mockReturnValueOnce(new Promise(done => { resolve = done; }));
  const old = await loadGridRoster();
  await vi.advanceTimersByTimeAsync(271_000);
  expect(query).toHaveBeenCalledTimes(2);
  expect(await loadGridRoster()).toBe(old);
  await vi.advanceTimersByTimeAsync(30_000);
  const waiting = loadGridRoster();
  resolve(rows('New'));
  expect((await waiting)?.players[0].nameEn).toBe('New');
  expect(query).toHaveBeenCalledTimes(2);
});

it('keeps valid data on refresh error without extending its expiry', async () => {
  vi.useFakeTimers();
  query.mockResolvedValueOnce(rows('Old')).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(rows('New'));
  const old = await loadGridRoster();
  await vi.advanceTimersByTimeAsync(271_000);
  expect(await loadGridRoster()).toBe(old);
  await vi.advanceTimersByTimeAsync(30_000);
  expect((await loadGridRoster())?.players[0].nameEn).toBe('New');
});

it('cancels the scheduled query on admin invalidation', async () => {
  vi.useFakeTimers();
  query.mockResolvedValue(rows('Old'));
  await loadGridRoster();
  resetFootballGridTypeaheadCache();
  await vi.advanceTimersByTimeAsync(310_000);
  expect(query).toHaveBeenCalledTimes(1);
});

it('retries a startup timeout once and reuses the result for the first search', async () => {
  vi.useFakeTimers();
  query.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(rows('New'));
  const warm = warmGridRoster();
  await vi.advanceTimersByTimeAsync(5000);
  await warm;
  expect((await loadGridRoster())?.players[0].nameEn).toBe('New');
  expect(query).toHaveBeenCalledTimes(2);
});

const ask = async (q: string) => {
  const res = { headers: {} as Record<string, string>, body: null as null | { items: Array<{ nameEn: string }> }, setHeader(k: string, v: string) { this.headers[k] = v; }, json(b: never) { this.body = b; } };
  await footballGridTypeaheadController.suggest({ validated: { query: { q, locale: 'en' } } } as never, res as never);
  return { names: res.body!.items.map((item) => item.nameEn), cache: res.headers['Cache-Control'] };
};

it('suggests from the renamed roster even when an older load finishes last, and lets that be cached', async () => {
  let resolve!: (v: ReturnType<typeof rows>) => void;
  query.mockReturnValueOnce(new Promise((done) => { resolve = done; })).mockResolvedValue(rows('Ivo Newman'));
  const early = ask('ivo');
  resetFootballGridTypeaheadCache();
  expect((await ask('ivo')).names).toEqual(['Ivo Newman']);
  resolve(rows('Ivo Oldman'));
  expect((await early).names).toEqual(['Ivo Newman']);
  await vi.waitFor(async () => expect(await ask('ivo')).toEqual({ names: ['Ivo Newman'], cache: 'public, max-age=600' }));
});

it('offers little-known footballers where the well-known ones leave room, and reads each answer list once', async () => {
  const person = (id: string, nameEn: string) => ({ id, nameEn, nameKa: null, nameRu: null, nameEl: null, nameAr: null });
  const page = vi.mocked(footballGridEligibilityRepo.getLittleKnownPage);
  page.mockClear();
  vi.mocked(footballGridEligibilityRepo.getActiveVersion).mockResolvedValue('answers-2');
  page.mockResolvedValue([person('9', 'Quill Marrow'), person('8', 'Quill Known'), person('7', 'Quilla Best')]);
  query.mockResolvedValue([{ release_id: 'a', release_key: 'v1', id: '1', name_en: 'Quill Known' }]);
  await loadGridRoster();
  await vi.waitFor(async () => expect((await ask('quill')).names).toEqual(['Quill Known', 'Quilla Best', 'Quill Marrow']));
  expect((await ask('quill')).cache).toContain('public');
  expect((await loadGridRoster())?.players.map((player) => player.nameEn)).toEqual(['Quill Known']);
  expect(page).toHaveBeenCalledTimes(1);
});

it('keeps the names it has while a new answer list cannot be read, and tries again at the next refresh', async () => {
  const page = vi.mocked(footballGridEligibilityRepo.getLittleKnownPage);
  vi.mocked(footballGridEligibilityRepo.getActiveVersion).mockResolvedValue('answers-3');
  page.mockClear();
  page.mockRejectedValueOnce(new Error('busy'));
  query.mockResolvedValue(rows('Quill Known'));
  await loadGridRoster();
  await vi.waitFor(() => expect(page).toHaveBeenCalledTimes(1));
  expect((await ask('quill')).names[0]).toBe('Quill Known');
  resetFootballGridTypeaheadCache();
  await vi.waitFor(async () => { await loadGridRoster(); expect(page).toHaveBeenCalledWith('answers-3', null, expect.any(Number)); });
});
