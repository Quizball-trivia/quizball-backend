import { beforeEach, expect, it, vi } from 'vitest';
import { stepRating } from '../../src/modules/rank/rank.formula.js';
import { rankPreview } from '../../src/modules/rank/rank.preview.js';

const { query, admission, rating, meetings } = vi.hoisted(() => ({
  query: vi.fn(), admission: vi.fn(), rating: vi.fn(), meetings: vi.fn(),
}));
vi.mock('../../src/modules/rank/rank.db.js', () => ({ db: () => query, rankLayerReady: async () => true }));
vi.mock('../../src/modules/rank/rank.repo.js', () => ({ rankRepo: { admission, rating, meetings } }));
vi.mock('../../src/modules/football-grid/football-grid.rank.js', () => ({ GRID_RANK_KEY: 'football_grid', gridBotMmr: () => 950 }));

const state = { mmr: 1100, rp: 800, placementPlayed: 3 };
beforeEach(() => {
  vi.resetAllMocks();
  query.mockResolvedValue([{}]);
  admission.mockResolvedValue({ game_key: 'pistas', season_id: 3, formula_version: 1,
    seats: [{ userId: 'me', kind: 'user' }, { userId: 'them', kind: 'user', mmr: 900 }] });
  rating.mockResolvedValue({ mmr: 1100, rp: 800, placement_played: 3 });
  meetings.mockResolvedValue(2);
});

it('uses this game and live opponent rating with the repeat adjustment, returning only public deltas', async () => {
  expect(await rankPreview('me', 'room', 'm')).toEqual({
    source: 'room', matchId: 'm', game: 'pistas',
    deltas: { win: stepRating(state, 1100, 'win', .5).deltaRp, loss: stepRating(state, 1100, 'loss', .5).deltaRp },
  });
  expect(rating).toHaveBeenCalledWith(undefined, 'me', 'pistas', 3);
});

it('does not expose a preview for spectators, closed matches or friendly rooms', async () => {
  expect(await rankPreview('other', 'room', 'm')).toBeNull();
  query.mockResolvedValue([]);
  expect(await rankPreview('me', 'room', 'm')).toBeNull();
  admission.mockResolvedValue(null);
  expect(await rankPreview('me', 'room', 'm')).toBeNull();
  expect(rating).not.toHaveBeenCalled();
});

it('confirms the ranked game without suggesting points during placement', async () => {
  rating.mockResolvedValue(null);
  expect(await rankPreview('me', 'room', 'm')).toEqual({ source: 'room', matchId: 'm', game: 'pistas' });
});

it('uses the pinned Grid bot level and includes draws', async () => {
  query.mockResolvedValue([{ season: 3, opponent: 'bot', bot: true, tier: 'Reserve' }]);
  expect(await rankPreview('me', 'grid', 'm')).toMatchObject({
    game: 'football_grid', deltas: { draw: stepRating(state, 950, 'draw').deltaRp },
  });
  expect(meetings).not.toHaveBeenCalled();
  expect(rating).toHaveBeenCalledTimes(1);
});
