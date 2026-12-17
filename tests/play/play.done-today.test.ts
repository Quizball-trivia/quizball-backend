import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

vi.mock('../../src/modules/play/play.repo.js', () => ({
  playRepo: { favourites: vi.fn(), replaceFavourites: vi.fn(), doneOn: vi.fn(), goalsOn: vi.fn() },
}));

const { playRepo } = await import('../../src/modules/play/play.repo.js');
const { playService } = await import('../../src/modules/play/play.service.js');
const { DAILY_RUN_TABLES } = await import('../../src/modules/play/play.games.js');

describe('done today', () => {
  beforeEach(() => {
    vi.mocked(playRepo.doneOn).mockReset().mockResolvedValue(['football-codenames']);
    vi.mocked(playRepo.goalsOn).mockReset().mockResolvedValue({ started: 0, open: 0 });
  });

  it('Codenames is one of the run games', () => {
    expect(Object.values(DAILY_RUN_TABLES)).toContain('football-codenames');
  });

  it('Guess the Goal is done once the five goals are used up and none is open, on its own (Georgia) day', async () => {
    // 21:00 UTC: already the 18th in Georgia, still the 17th in Buenos Aires.
    vi.mocked(playRepo.goalsOn).mockResolvedValue({ started: 5, open: 0 });
    expect(await playService.doneToday('member-1', new Date('2026-12-17T21:00:00Z'))).toEqual({
      day: '2026-12-17', games: ['football-codenames'], ownDay: [{ game: 'mini-guess-the-goal', day: '2026-12-18' }],
    });
    expect(playRepo.goalsOn).toHaveBeenCalledWith('member-1', '2026-12-18', 'Asia/Tbilisi');
  });

  it.each([{ started: 4, open: 0 }, { started: 5, open: 1 }])('is not done with $started started and $open open', async (goals) => {
    vi.mocked(playRepo.goalsOn).mockResolvedValue(goals);
    expect(await playService.doneToday('member-1', new Date('2026-12-17T12:00:00Z'))).toEqual({ day: '2026-12-17', games: ['football-codenames'] });
  });
});
