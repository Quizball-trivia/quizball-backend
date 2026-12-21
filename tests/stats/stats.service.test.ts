import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../src/modules/stats/stats.repo.js', () => ({
  statsRepo: {
    getUserModeStats: vi.fn(),
    getRankedStatsSplitAtBoundary: vi.fn(),
    listRecentMatchesForUser: vi.fn(),
    listRecentRoomMatchesForUser: vi.fn(),
    listRecentFormsForUsers: vi.fn(),
  },
}));

vi.mock('../../src/modules/ranked/ranked.repo.js', () => ({
  rankedRepo: {
    listRecentCompletedSeasonResets: vi.fn(),
  },
}));

import { statsRepo } from '../../src/modules/stats/stats.repo.js';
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
    (statsRepo.listRecentRoomMatchesForUser as Mock).mockResolvedValue([]);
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

const ME = '00000000-0000-0000-0000-0000000000a1';
const RIVAL = '00000000-0000-0000-0000-0000000000a2';
const legacyRow = (over: Record<string, unknown>) => ({
  match_id: '00000000-0000-0000-0000-0000000000b1',
  mode: 'friendly',
  status: 'completed',
  winner_user_id: null,
  ended_at: '2026-12-21T10:00:00.000Z',
  started_at: '2026-12-21T09:55:00.000Z',
  player_score: 0,
  opponent_score: 0,
  player_goals: 0,
  player_penalty_goals: 0,
  opponent_goals: 0,
  opponent_penalty_goals: 0,
  winner_decision_method: null,
  cancelled_no_contest: false,
  ranked_delta_rp: null,
  ranked_is_placement: null,
  opponent_id: RIVAL,
  opponent_username: 'Rival Inventado',
  opponent_avatar_url: null,
  opponent_avatar_customization: null,
  opponent_is_ai: false,
  opponent_rp: null,
  opponent_placement_status: null,
  player_placement: null,
  player_count: 2,
  opponents: null,
  game_variant: 'friendly_possession',
  grid_origin: null,
  grid_self_wins: null,
  grid_opp_wins: null,
  grid_series_status: null,
  grid_series_winner: null,
  grid_closed_reason: null,
  rank_delta_rp: null,
  rank_placement: null,
  auction_origin: null,
  auction_version: null,
  auction_forfeited: null,
  ...over,
});

describe('statsService.getRecentMatchesForUser per game (Season 3 profile)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (statsRepo.listRecentRoomMatchesForUser as Mock).mockResolvedValue([]);
  });

  it('shows a ranked Tic Tac Toe series as one ranked Tic Tac Toe row with the series tally and its RP', async () => {
    (statsRepo.listRecentMatchesForUser as Mock).mockResolvedValue([
      legacyRow({
        game_variant: 'football_grid', winner_user_id: RIVAL, grid_origin: 'random', grid_self_wins: 0, grid_opp_wins: 2,
        grid_series_status: 'closed', grid_series_winner: RIVAL, grid_closed_reason: 'decided', rank_delta_rp: -12, rank_placement: true,
      }),
    ]);
    const [row] = await statsService.getRecentMatchesForUser(ME, 10);
    expect(row).toEqual(expect.objectContaining({
      game: 'mini-football-grid', mode: 'ranked', competition: 'placement', result: 'loss',
      playerGoals: 0, opponentGoals: 2, winnerDecisionMethod: 'goals', rpDelta: -12, apDelta: null,
    }));
  });

  it('keeps a friend Tic Tac Toe series friendly, and a forfeit as a forfeit', async () => {
    (statsRepo.listRecentMatchesForUser as Mock).mockResolvedValue([
      legacyRow({
        game_variant: 'football_grid', winner_user_id: ME, grid_origin: 'code', grid_self_wins: 1, grid_opp_wins: 0,
        grid_series_status: 'closed', grid_series_winner: ME, grid_closed_reason: 'forfeit', rank_delta_rp: 5,
      }),
    ]);
    const [row] = await statsService.getRecentMatchesForUser(ME, 10);
    expect(row).toEqual(expect.objectContaining({ game: 'mini-football-grid', competition: 'friendly', result: 'win', winnerDecisionMethod: 'forfeit', rpDelta: null }));
  });

  it('gives an Auction its place and the AP it paid (3rd of an Auction 2.0 queue table: +15 AP)', async () => {
    (statsRepo.listRecentMatchesForUser as Mock).mockResolvedValue([
      legacyRow({ mode: 'auction', game_variant: 'auction', player_placement: 3, player_count: 4, auction_origin: 'queue', auction_version: 2, auction_forfeited: false }),
    ]);
    const [row] = await statsService.getRecentMatchesForUser(ME, 10);
    expect(row).toEqual(expect.objectContaining({ game: 'auction', competition: 'auction', result: 'loss', placement: 3, apDelta: 15 }));
  });

  it('pays no AP for a friend lobby Auction or a forfeit', async () => {
    (statsRepo.listRecentMatchesForUser as Mock).mockResolvedValue([
      legacyRow({ match_id: '00000000-0000-0000-0000-0000000000b2', mode: 'auction', game_variant: 'auction', player_placement: 1, auction_origin: 'lobby', auction_version: 2 }),
      legacyRow({ match_id: '00000000-0000-0000-0000-0000000000b3', mode: 'auction', game_variant: 'auction', player_placement: 3, auction_origin: 'queue', auction_version: 2, auction_forfeited: true }),
    ]);
    const rows = await statsService.getRecentMatchesForUser(ME, 10);
    expect(rows.map((r) => r.apDelta)).toEqual([null, 0]);
  });

  it('adds Kick Off room matches, newest first, with their rated result, goals, penalties and RP', async () => {
    (statsRepo.listRecentMatchesForUser as Mock).mockResolvedValue([legacyRow({ ended_at: '2026-12-21T09:00:00.000Z' })]);
    (statsRepo.listRecentRoomMatchesForUser as Mock).mockResolvedValue([{
      match_id: '00000000-0000-0000-0000-0000000000c1',
      ended_at: new Date('2026-12-21T11:00:00.000Z'),
      status: 'completed',
      origin: 'queue',
      standings: [
        { userId: ME, place: 1, points: 2, roundWins: 3 },
        { userId: RIVAL, place: 2, points: 2, roundWins: 1 },
      ],
      rated: { kind: 'result', cause: 'score', sides: [{ userId: ME, result: 'win', points: 2 }, { userId: RIVAL, result: 'loss', points: 2 }] },
      seat_place: 1, seat_points: 2, seat_count: 2, seat_firsts: 1,
      opponent_id: RIVAL, opponent_username: 'Rival Inventado', opponent_avatar_url: null, opponent_avatar_customization: null, opponent_is_ai: false,
      rank_delta_rp: 21, rank_placement: false,
    }]);
    const rows = await statsService.getRecentMatchesForUser(ME, 10);
    expect(rows.map((r) => r.game)).toEqual(['match', 'match']);
    expect(rows[0]).toEqual(expect.objectContaining({
      matchId: '00000000-0000-0000-0000-0000000000c1', mode: 'ranked', competition: 'ranked', result: 'win',
      playerGoals: 2, opponentGoals: 2, playerPenaltyGoals: 3, opponentPenaltyGoals: 1, winnerDecisionMethod: 'penalty_goals', rpDelta: 21,
      endedAt: '2026-12-21T11:00:00.000Z',
    }));
  });

  it('leaves out a room match that was no contest', async () => {
    (statsRepo.listRecentMatchesForUser as Mock).mockResolvedValue([]);
    (statsRepo.listRecentRoomMatchesForUser as Mock).mockResolvedValue([{
      match_id: '00000000-0000-0000-0000-0000000000c2', ended_at: new Date('2026-12-21T11:00:00.000Z'), status: 'cancelled', origin: 'queue',
      standings: null, rated: { kind: 'no_contest' }, seat_place: null, seat_points: null, seat_count: 2, seat_firsts: 0,
      opponent_id: RIVAL, opponent_username: 'Rival Inventado', opponent_avatar_url: null, opponent_avatar_customization: null, opponent_is_ai: false,
      rank_delta_rp: null, rank_placement: null,
    }]);
    expect(await statsService.getRecentMatchesForUser(ME, 10)).toEqual([]);
  });
});

describe('statsService.getRecentFormsForUsers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('maps wins, losses, and draws for every requested user', async () => {
    (statsRepo.listRecentFormsForUsers as Mock).mockResolvedValue([
      { user_id: 'u1', winner_user_id: 'u1', ended_at: '2026-07-19T10:00:00Z' },
      { user_id: 'u1', winner_user_id: null, ended_at: '2026-07-18T10:00:00Z' },
      { user_id: 'u2', winner_user_id: 'u1', ended_at: '2026-07-19T10:00:00Z' },
    ]);

    const forms = await statsService.getRecentFormsForUsers(['u1', 'u2', 'u3', 'u1'], 3);

    expect(forms).toEqual(new Map([
      ['u1', ['W', 'D']],
      ['u2', ['L']],
      ['u3', []],
    ]));
    expect(statsRepo.listRecentFormsForUsers).toHaveBeenCalledWith(['u1', 'u2', 'u3'], 3);
  });
});
