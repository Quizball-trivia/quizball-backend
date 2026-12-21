import { beforeEach, expect, it, vi } from 'vitest';
import { rankPreview } from '../../src/modules/rank/rank.preview.js';

const { stakesFor } = vi.hoisted(() => ({ stakesFor: vi.fn() }));
vi.mock('../../src/modules/rank/rank.service.js', () => ({ rankService: { stakesFor } }));

const rated = { source: 'room', matchId: 'm', game: 'pistas', state: 'rated', rivals: [], elo: 1100, tier: 'Rotation', stakes: [14, -26] };
beforeEach(() => vi.resetAllMocks());

it('returns the pinned stakes of the asking seat', async () => {
  stakesFor.mockResolvedValue(rated);
  expect(await rankPreview('me', 'room', 'm')).toEqual({ source: 'room', matchId: 'm', game: 'pistas', deltas: { win: 14, loss: -26 } });
  expect(stakesFor).toHaveBeenCalledWith('me', 'room', 'm');
});

it('includes the draw when the game has one', async () => {
  stakesFor.mockResolvedValue({ ...rated, source: 'grid', game: 'football_grid', draw: -6 });
  expect(await rankPreview('me', 'grid', 'm')).toEqual({ source: 'grid', matchId: 'm', game: 'football_grid', deltas: { win: 14, loss: -26, draw: -6 } });
});

it('shows the stakes in placement games too', async () => {
  stakesFor.mockResolvedValue({ ...rated, placement: { played: 1, needed: 3 } });
  expect(await rankPreview('me', 'room', 'm')).toEqual({ source: 'room', matchId: 'm', game: 'pistas', deltas: { win: 14, loss: -26 } });
});

it('says nothing about a match that does not count for this seat', async () => {
  stakesFor.mockResolvedValue({ ...rated, state: 'unrated', stakes: undefined });
  expect(await rankPreview('me', 'room', 'm')).toBeNull();
});

it('says nothing to spectators or about unrated matches', async () => {
  stakesFor.mockResolvedValue({ source: 'room', matchId: 'm', game: '', state: 'unrated', rivals: [] });
  expect(await rankPreview('other', 'room', 'm')).toBeNull();
});
