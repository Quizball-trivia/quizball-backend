import { afterEach, describe, expect, it, vi } from 'vitest';
import { rankRepo } from '../../src/modules/rank/rank.repo.js';
import { rankService } from '../../src/modules/rank/rank.service.js';

describe('a Tic Tac Toe series result', () => {
  afterEach(() => vi.restoreAllMocks());

  it('is answered under the board match its screen asked about, read from the series', async () => {
    vi.spyOn(rankRepo, 'gridContest').mockResolvedValue('series');
    const admission = vi.spyOn(rankRepo, 'admission').mockResolvedValue({ game_key: 'football_grid', seats: [{ userId: 'u', kind: 'user' }] } as never);
    vi.spyOn(rankRepo, 'ownedSeats').mockResolvedValue(['u']);
    vi.spyOn(rankRepo, 'outcomeState').mockResolvedValue(null);
    expect(await rankService.resultFor('u', 'grid', 'board-2')).toMatchObject({ matchId: 'board-2', state: 'pending' });
    expect(admission).toHaveBeenCalledWith(undefined, 'grid', 'series');
  });
});
