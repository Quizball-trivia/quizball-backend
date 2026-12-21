import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../src/modules/stats/stats.repo.js', () => ({
  statsRepo: {
    getUserModeStats: vi.fn(),
    getRankedStatsSplitAtBoundary: vi.fn(),
    listRecentMatchesForUser: vi.fn(),
    listRecentFormsForUsers: vi.fn(),
  },
}));

vi.mock('../../src/modules/stats/kick-off.repo.js', () => ({
  kickOffStatsRepo: { closedSeasons: vi.fn(async () => []), totals: vi.fn(async () => []), otherGames: vi.fn(async () => []), recent: vi.fn(async () => []) },
}));

vi.mock('../../src/modules/ranked/ranked.repo.js', () => ({
  rankedRepo: {
    listRecentCompletedSeasonResets: vi.fn(),
  },
}));

import { statsRepo } from '../../src/modules/stats/stats.repo.js';
import { kickOffStatsRepo } from '../../src/modules/stats/kick-off.repo.js';
import { rankedRepo } from '../../src/modules/ranked/ranked.repo.js';
import {
  _resetSeasonBoundaryCacheForTests,
  statsService,
} from '../../src/modules/stats/stats.service.js';

const EMPTY_SPLIT = {
  previous_wins: 0,
  previous_losses: 0,
  previous_draws: 0,
  current_wins: 0,
  current_losses: 0,
  current_draws: 0,
};

describe('statsService.getUserStatsSummary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetSeasonBoundaryCacheForTests();
    (rankedRepo.listRecentCompletedSeasonResets as Mock).mockResolvedValue([]);
    (statsRepo.getRankedStatsSplitAtBoundary as Mock).mockResolvedValue(EMPTY_SPLIT);
  });

  it('splits ranked W/D/L at the latest completed season boundary', async () => {
    const completedAt = '2026-07-21T00:00:00.000Z';
    (statsRepo.getUserModeStats as Mock).mockResolvedValue([]);
    (rankedRepo.listRecentCompletedSeasonResets as Mock).mockResolvedValue([
      { seasonNumber: 1, completedAt },
    ]);
    (statsRepo.getRankedStatsSplitAtBoundary as Mock).mockResolvedValue({
      previous_wins: 5,
      previous_losses: 3,
      previous_draws: 2,
      current_wins: 1,
      current_losses: 0,
      current_draws: 0,
    });

    const summary = await statsService.getUserStatsSummary('user-1');

    expect(summary.rankedSeasons.previous).toEqual({
      gamesPlayed: 10,
      wins: 5,
      losses: 3,
      draws: 2,
      winRate: 50,
    });
    expect(summary.rankedSeasons.current).toEqual({
      gamesPlayed: 1,
      wins: 1,
      losses: 0,
      draws: 0,
      winRate: 100,
    });
    expect(summary.rankedSeasons.currentSeasonNumber).toBe(2);
    expect(summary.rankedSeasons.previousSeasonNumber).toBe(1);
    expect(statsRepo.getRankedStatsSplitAtBoundary).toHaveBeenCalledWith('user-1', completedAt, '1970-01-01T00:00:00Z');
  });

  it('adds Kick Off: ranked to the season and ranked records, friend matches to friendly, both to the total', async () => {
    (statsRepo.getUserModeStats as Mock).mockResolvedValue([{ mode: 'ranked', games_played: 4, wins: 1, losses: 3, draws: 0 }]);
    (statsRepo.getRankedStatsSplitAtBoundary as Mock).mockResolvedValue({ ...EMPTY_SPLIT, previous_wins: 1, previous_losses: 3 });
    (kickOffStatsRepo.totals as Mock).mockResolvedValueOnce([
      { ranked: true, season: 'current', result: 'win', played: 2 },
      { ranked: true, season: 'current', result: 'loss', played: 1 },
      { ranked: true, season: 'previous', result: 'draw', played: 1 },
      { ranked: false, season: 'current', result: 'win', played: 2 },
      { ranked: false, season: 'older', result: 'loss', played: 1 },
    ]);

    const summary = await statsService.getUserStatsSummary('user-1');

    expect(summary.rankedSeasons.current).toEqual({ gamesPlayed: 3, wins: 2, losses: 1, draws: 0, winRate: 66.67 });
    expect(summary.rankedSeasons.previous).toEqual({ gamesPlayed: 5, wins: 1, losses: 3, draws: 1, winRate: 20 });
    expect(summary.ranked).toMatchObject({ gamesPlayed: 8, wins: 3, losses: 4, draws: 1 });
    expect(summary.friendly).toMatchObject({ gamesPlayed: 3, wins: 2, losses: 1, draws: 0 });
    expect(summary.overall).toEqual({ gamesPlayed: 11, wins: 5, losses: 5, draws: 1, winRate: 45.45 });
  });

  it('follows the shared season calendar once it closes a season the old ladder never reset', async () => {
    (statsRepo.getUserModeStats as Mock).mockResolvedValue([]);
    (rankedRepo.listRecentCompletedSeasonResets as Mock).mockResolvedValue([{ seasonNumber: 2, completedAt: '2026-12-12T00:00:00.000Z' }]);
    (kickOffStatsRepo.closedSeasons as Mock).mockResolvedValueOnce([{ seasonNumber: 3, completedAt: '2027-02-28T00:00:00.000Z' }]);

    const summary = await statsService.getUserStatsSummary('user-1');

    expect(summary.rankedSeasons).toMatchObject({ currentSeasonNumber: 4, previousSeasonNumber: 3 });
    expect(kickOffStatsRepo.totals).toHaveBeenCalledWith('user-1', 4);
    expect(statsRepo.getRankedStatsSplitAtBoundary).toHaveBeenCalledWith('user-1', '2027-02-28T00:00:00.000Z', '2026-12-12T00:00:00.000Z');
  });

  it('counts Tic Tac Toe and the room games in lifetime totals only', async () => {
    (kickOffStatsRepo.otherGames as Mock).mockResolvedValueOnce([{ result: 'win', played: 3 }, { result: 'loss', played: 1 }]);
    const summary = await statsService.getUserStatsSummary('user-1');
    expect(summary.overall).toEqual({ gamesPlayed: 4, wins: 3, losses: 1, draws: 0, winRate: 75 });
    expect(summary.ranked.gamesPlayed + summary.friendly.gamesPlayed + summary.rankedSeasons.current.gamesPlayed).toBe(0);
  });

  it('counts Auction in lifetime totals without replacing friendly results', async () => {
    (statsRepo.getUserModeStats as Mock).mockResolvedValue([
      { mode: 'ranked', games_played: 10, wins: 7, losses: 2, draws: 1 },
      { mode: 'friendly', games_played: 4, wins: 1, losses: 2, draws: 1 },
      { mode: 'auction', games_played: 6, wins: 3, losses: 3, draws: 0 },
    ]);

    const summary = await statsService.getUserStatsSummary('user-1');

    expect(summary.overall).toEqual({ gamesPlayed: 20, wins: 11, losses: 7, draws: 2, winRate: 55 });
    expect(summary.friendly).toEqual({ gamesPlayed: 4, wins: 1, losses: 2, draws: 1, winRate: 25 });
    expect(summary.ranked.gamesPlayed).toBe(10);
  });

  it('computes per-mode and overall stats correctly', async () => {
    (statsRepo.getUserModeStats as Mock).mockResolvedValue([
      { mode: 'ranked', games_played: 10, wins: 7, losses: 2, draws: 1 },
      { mode: 'friendly', games_played: 4, wins: 1, losses: 2, draws: 1 },
    ]);

    const summary = await statsService.getUserStatsSummary('user-1');

    expect(summary.ranked).toEqual({
      gamesPlayed: 10,
      wins: 7,
      losses: 2,
      draws: 1,
      winRate: 70,
    });
    expect(summary.friendly).toEqual({
      gamesPlayed: 4,
      wins: 1,
      losses: 2,
      draws: 1,
      winRate: 25,
    });
    expect(summary.overall).toEqual({
      gamesPlayed: 14,
      wins: 8,
      losses: 4,
      draws: 2,
      winRate: 57.14,
    });
  });
});

describe('statsService.getRecentMatchesForUser', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('maps ranked wins with positive RP deltas correctly', async () => {
    const userId = '00000000-0000-0000-0000-000000000021';
    (statsRepo.listRecentMatchesForUser as Mock).mockResolvedValue([
      {
        match_id: '00000000-0000-0000-0000-000000000022',
        mode: 'ranked',
        status: 'completed',
        winner_user_id: userId,
        ended_at: '2026-04-09T18:00:00.000Z',
        started_at: '2026-04-09T17:50:00.000Z',
        player_score: 3,
        opponent_score: 1,
        player_goals: 3,
        player_penalty_goals: 0,
        opponent_goals: 1,
        opponent_penalty_goals: 0,
        winner_decision_method: 'goals',
        ranked_delta_rp: 28,
        ranked_is_placement: false,
        opponent_id: '00000000-0000-0000-0000-000000000023',
        opponent_username: 'gotcha',
        opponent_avatar_url: 'https://example.com/avatar.png',
        opponent_is_ai: false,
      },
    ]);

    const matches = await statsService.getRecentMatchesForUser(userId, 10);

    expect(matches).toEqual([
      expect.objectContaining({
        mode: 'ranked',
        competition: 'ranked',
        result: 'win',
        winnerDecisionMethod: 'goals',
        rpDelta: 28,
        opponent: expect.objectContaining({
          id: '00000000-0000-0000-0000-000000000023',
          username: 'gotcha',
          avatarUrl: 'https://example.com/avatar.png',
          isAi: false,
        }),
      }),
    ]);
  });

  it('maps friendly matches to friendly competition with null RP delta', async () => {
    const userId = '00000000-0000-0000-0000-000000000031';
    (statsRepo.listRecentMatchesForUser as Mock).mockResolvedValue([
      {
        match_id: '00000000-0000-0000-0000-000000000032',
        mode: 'friendly',
        status: 'completed',
        winner_user_id: '00000000-0000-0000-0000-000000000033',
        ended_at: '2026-04-09T19:00:00.000Z',
        started_at: '2026-04-09T18:55:00.000Z',
        player_score: 2,
        opponent_score: 4,
        player_goals: 2,
        player_penalty_goals: 0,
        opponent_goals: 4,
        opponent_penalty_goals: 0,
        winner_decision_method: 'goals',
        ranked_delta_rp: 99,
        ranked_is_placement: false,
        opponent_id: '00000000-0000-0000-0000-000000000033',
        opponent_username: 'friend-1',
        opponent_avatar_url: null,
        opponent_is_ai: false,
      },
    ]);

    const matches = await statsService.getRecentMatchesForUser(userId, 10);

    expect(matches).toEqual([
      expect.objectContaining({
        mode: 'friendly',
        competition: 'friendly',
        result: 'loss',
        winnerDecisionMethod: 'goals',
        rpDelta: null,
        opponent: expect.objectContaining({
          username: 'friend-1',
          isAi: false,
        }),
      }),
    ]);
  });

  it('labels Tic Tac Toe queue games ranked or placement, not friendly', async () => {
    const base = {
      mode: 'friendly', status: 'completed', winner_user_id: null, ended_at: '2026-12-20T10:00:00.000Z',
      started_at: '2026-12-20T09:55:00.000Z', player_score: 0, opponent_score: 0, player_goals: 0, player_penalty_goals: 0,
      opponent_goals: 0, opponent_penalty_goals: 0, winner_decision_method: null, ranked_delta_rp: null, ranked_is_placement: null,
      opponent_id: null, opponent_username: 'Rival', opponent_avatar_url: null, opponent_is_ai: false,
    };
    (statsRepo.listRecentMatchesForUser as Mock).mockResolvedValue([
      { ...base, match_id: 'a', grid_ranked: true, grid_placement: false },
      { ...base, match_id: 'b', grid_ranked: true, grid_placement: true },
      { ...base, match_id: 'c', grid_ranked: false, grid_placement: false },
    ]);

    const matches = await statsService.getRecentMatchesForUser('00000000-0000-0000-0000-000000000061', 10);

    expect(matches.map((m) => [m.competition, m.rpDelta])).toEqual([['ranked', null], ['placement', null], ['friendly', null]]);
  });

  it('reads Auction history like form: 1st wins, a shared 1st with no winner draws, below it loses', async () => {
    const base = {
      mode: 'auction', status: 'completed', ended_at: '2026-12-20T10:00:00.000Z', started_at: '2026-12-20T09:55:00.000Z',
      player_score: 0, opponent_score: 0, player_goals: 0, player_penalty_goals: 0, opponent_goals: 0, opponent_penalty_goals: 0,
      winner_decision_method: null, ranked_delta_rp: null, ranked_is_placement: null, opponent_id: null, opponent_username: 'Rival',
      opponent_avatar_url: null, opponent_is_ai: false, grid_ranked: null, grid_placement: null,
    };
    const me = '00000000-0000-0000-0000-000000000071';
    (statsRepo.listRecentMatchesForUser as Mock).mockResolvedValue([
      { ...base, match_id: 'a', winner_user_id: me, player_placement: 1 },
      { ...base, match_id: 'b', winner_user_id: null, player_placement: 1 },
      { ...base, match_id: 'c', winner_user_id: null, player_placement: 4 },
    ]);

    const matches = await statsService.getRecentMatchesForUser(me, 10);

    expect(matches.map((m) => m.result)).toEqual(['win', 'draw', 'loss']);
  });

  it('maps cancelled no-contest abandoned matches', async () => {
    const userId = '00000000-0000-0000-0000-000000000051';
    (statsRepo.listRecentMatchesForUser as Mock).mockResolvedValue([
      {
        match_id: '00000000-0000-0000-0000-000000000052',
        mode: 'ranked',
        status: 'abandoned',
        winner_user_id: null,
        ended_at: '2026-06-16T23:30:00.000Z',
        started_at: '2026-06-16T23:29:00.000Z',
        player_score: 0,
        opponent_score: 0,
        player_goals: 0,
        player_penalty_goals: 0,
        opponent_goals: 0,
        opponent_penalty_goals: 0,
        winner_decision_method: 'forfeit',
        cancelled_no_contest: true,
        ranked_delta_rp: null,
        ranked_is_placement: false,
        opponent_id: '00000000-0000-0000-0000-000000000053',
        opponent_username: 'cancelled-opponent',
        opponent_avatar_url: null,
        opponent_is_ai: false,
      },
    ]);

    const matches = await statsService.getRecentMatchesForUser(userId, 10);

    expect(matches).toEqual([
      expect.objectContaining({
        status: 'abandoned',
        result: 'draw',
        winnerDecisionMethod: 'forfeit',
        cancelledNoContest: true,
        rpDelta: null,
      }),
    ]);
  });
});

describe('statsService.getRecentFormsForUsers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('maps wins, losses, and draws for every requested user', async () => {
    (statsRepo.listRecentFormsForUsers as Mock).mockResolvedValue([
      { user_id: 'u1', winner_user_id: 'u1', mode: 'ranked', placement: null, ended_at: '2026-07-19T10:00:00Z' },
      { user_id: 'u1', winner_user_id: null, mode: 'ranked', placement: null, ended_at: '2026-07-18T10:00:00Z' },
      { user_id: 'u2', winner_user_id: 'u1', mode: 'ranked', placement: null, ended_at: '2026-07-19T10:00:00Z' },
    ]);

    const forms = await statsService.getRecentFormsForUsers(['u1', 'u2', 'u3', 'u1'], 3);

    expect(forms).toEqual(new Map([
      ['u1', ['W', 'D']],
      ['u2', ['L']],
      ['u3', []],
    ]));
    expect(statsRepo.listRecentFormsForUsers).toHaveBeenCalledWith(['u1', 'u2', 'u3'], 3);
  });

  it('counts an Auction without a winner as a loss below first place (everyone walked out)', async () => {
    (statsRepo.listRecentFormsForUsers as Mock).mockResolvedValue([
      { user_id: 'u1', winner_user_id: null, mode: 'auction', placement: 4, ended_at: '2026-12-20T10:00:00Z' },
      { user_id: 'u1', winner_user_id: null, mode: 'auction', placement: 1, ended_at: '2026-12-19T10:00:00Z' },
    ]);

    const forms = await statsService.getRecentFormsForUsers(['u1'], 3);

    expect(forms.get('u1')).toEqual(['L', 'D']);
  });
});
