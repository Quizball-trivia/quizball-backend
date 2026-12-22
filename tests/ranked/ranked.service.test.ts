import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../src/core/logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('../../src/modules/matches/matches.repo.js', () => ({
  matchesRepo: {
    getMatch: vi.fn(),
  },
}));

vi.mock('../../src/modules/matches/match-players.repo.js', () => ({
  matchPlayersRepo: {
    listMatchPlayers: vi.fn(),
  },
}));

vi.mock('../../src/modules/users/users.repo.js', () => {
  const getById = vi.fn();
  return {
    usersRepo: {
      getById,
      getByIds: vi.fn(async (ids: string[]) => {
        const usersById = new Map<string, Awaited<ReturnType<typeof getById>>>();
        for (const id of [...new Set(ids)]) {
          const user = await getById(id);
          if (user) usersById.set(id, user);
        }
        return usersById;
      }),
    },
  };
});

vi.mock('../../src/modules/ranked/ranked.repo.js', () => ({
  rankedRepo: {
    ensureProfile: vi.fn(),
    normalizeTier: vi.fn(),
    getProfile: vi.fn(),
    getProfilesByUserIds: vi.fn(),
    getRpChangesForMatch: vi.fn(),
    applySettlement: vi.fn(),
    repairQpFromLedger: vi.fn().mockResolvedValue(0),
    listLeaderboard: vi.fn(),
  },
}));

import { matchesRepo } from '../../src/modules/matches/matches.repo.js';
import { matchPlayersRepo } from '../../src/modules/matches/match-players.repo.js';
import { usersRepo } from '../../src/modules/users/users.repo.js';
import { rankedRepo } from '../../src/modules/ranked/ranked.repo.js';
import { rankedService } from '../../src/modules/ranked/ranked.service.js';
import { setRewardsEnabledForTests } from '../../src/modules/rewards/rewards.service.js';
import type { MatchPlayerRow, MatchRow } from '../../src/modules/matches/matches.types.js';
import type { RankedProfileRow, RankedRpChangeRow, RankedTier } from '../../src/modules/ranked/ranked.types.js';

const NOW_ISO = new Date().toISOString();

function createProfile(overrides: Partial<RankedProfileRow> & {
  user_id: string;
  rp: number;
  tier: RankedTier;
}): RankedProfileRow {
  return {
    user_id: overrides.user_id,
    rp: overrides.rp,
    tier: overrides.tier,
    placement_status: overrides.placement_status ?? 'unplaced',
    placement_required: overrides.placement_required ?? 3,
    placement_played: overrides.placement_played ?? 0,
    placement_wins: overrides.placement_wins ?? 0,
    placement_seed_rp: overrides.placement_seed_rp ?? null,
    placement_perf_sum: overrides.placement_perf_sum ?? 0,
    placement_points_for_sum: overrides.placement_points_for_sum ?? 0,
    placement_points_against_sum: overrides.placement_points_against_sum ?? 0,
    current_win_streak: overrides.current_win_streak ?? 0,
    last_ranked_match_at: overrides.last_ranked_match_at ?? null,
    created_at: overrides.created_at ?? NOW_ISO,
    updated_at: overrides.updated_at ?? NOW_ISO,
  };
}

function createCompletedRankedMatch(
  matchId: string,
  winnerUserId: string | null,
  rankedContext?: unknown,
  winnerDecisionMethod: 'goals' | 'penalty_goals' | 'total_points_fallback' | 'forfeit' | 'draw' | null = null
): MatchRow {
  return {
    id: matchId,
    lobby_id: null,
    mode: 'ranked',
    status: 'completed',
    category_a_id: 'cat-a',
    category_b_id: 'cat-b',
    current_q_index: 10,
    total_questions: 12,
    state_payload: winnerDecisionMethod ? { winnerDecisionMethod } : null,
    ranked_context: (rankedContext as Record<string, unknown> | null) ?? null,
    started_at: NOW_ISO,
    ended_at: NOW_ISO,
    winner_user_id: winnerUserId,
  };
}

function createPlayer(
  userId: string,
  seat: number,
  totalPoints: number,
  correctAnswers = 0,
  goals = 0,
  penaltyGoals = 0
): MatchPlayerRow {
  return {
    match_id: 'm-1',
    user_id: userId,
    seat,
    total_points: totalPoints,
    correct_answers: correctAnswers,
    avg_time_ms: null,
    goals,
    penalty_goals: penaltyGoals,
  };
}

describe('rankedService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('maps RP to tier at boundaries', () => {
    const cases: Array<{ rp: number; expected: RankedTier }> = [
      { rp: 0, expected: 'Academy' },
      { rp: 299, expected: 'Academy' },
      { rp: 300, expected: 'Youth Prospect' },
      { rp: 599, expected: 'Youth Prospect' },
      { rp: 600, expected: 'Reserve' },
      { rp: 999, expected: 'Reserve' },
      { rp: 1000, expected: 'Bench' },
      { rp: 1499, expected: 'Bench' },
      { rp: 1500, expected: 'Rotation' },
      { rp: 2199, expected: 'Rotation' },
      { rp: 2200, expected: 'Starting11' },
      { rp: 2999, expected: 'Starting11' },
      { rp: 3000, expected: 'Key Player' },
      { rp: 3999, expected: 'Key Player' },
      { rp: 4000, expected: 'Captain' },
      { rp: 5199, expected: 'Captain' },
      { rp: 5200, expected: 'World-Class' },
      { rp: 6799, expected: 'World-Class' },
      { rp: 6800, expected: 'Legend' },
      { rp: 8999, expected: 'Legend' },
      { rp: 9000, expected: 'GOAT' },
      { rp: 12000, expected: 'GOAT' },
    ];

    for (const entry of cases) {
      expect(rankedService.tierFromRp(entry.rp)).toBe(entry.expected);
    }
  });

  it('evaluates placement requirement by status and count', () => {
    const unplaced = createProfile({
      user_id: 'u-1',
      rp: 1500,
      tier: 'Rotation',
      placement_status: 'unplaced',
      placement_played: 0,
      placement_required: 3,
    });
    const inProgress = createProfile({
      user_id: 'u-2',
      rp: 1500,
      tier: 'Rotation',
      placement_status: 'in_progress',
      placement_played: 2,
      placement_required: 3,
    });
    const placedIncompleteCount = createProfile({
      user_id: 'u-3',
      rp: 1500,
      tier: 'Rotation',
      placement_status: 'placed',
      placement_played: 2,
      placement_required: 3,
    });
    const placedComplete = createProfile({
      user_id: 'u-4',
      rp: 1500,
      tier: 'Rotation',
      placement_status: 'placed',
      placement_played: 3,
      placement_required: 3,
    });

    expect(rankedService.isPlacementRequired(unplaced)).toBe(true);
    expect(rankedService.isPlacementRequired(inProgress)).toBe(true);
    expect(rankedService.isPlacementRequired(placedIncompleteCount)).toBe(true);
    expect(rankedService.isPlacementRequired(placedComplete)).toBe(false);
  });

  it('normalizes a stale derived tier without writing a synthetic match ledger row', async () => {
    const stale = createProfile({
      user_id: 'u-stale-tier',
      rp: 4035,
      tier: 'Key Player',
      placement_status: 'placed',
      placement_played: 3,
    });
    const normalized = createProfile({
      ...stale,
      tier: 'Captain',
    });
    (rankedRepo.ensureProfile as Mock).mockResolvedValue(stale);
    (rankedRepo.normalizeTier as Mock).mockResolvedValue(normalized);

    const result = await rankedService.ensureProfile(stale.user_id);

    expect(rankedRepo.normalizeTier).toHaveBeenCalledOnce();
    expect(rankedRepo.normalizeTier).toHaveBeenCalledWith(stale.user_id, 4035, 'Captain');
    expect(rankedRepo.applySettlement).not.toHaveBeenCalled();
    expect(result).toBe(normalized);
  });

  // Season 2026 formula, regular (goals) win/loss with goal margin 0 (both
  // players' goals default to 0 in createPlayer → no margin bonus):
  //   win  = +50, +10 more if the opponent was strictly higher-ranked
  //   loss = -25 (floored at 0 RP)
  it.each([
    { name: 'equal-rank win', playerRp: 1200, opponentRp: 1200, winnerUserId: 'u-1', delta: 50, newRp: 1250 },
    { name: 'win vs higher rank (+10 stronger)', playerRp: 1000, opponentRp: 1500, winnerUserId: 'u-1', delta: 60, newRp: 1060 },
    { name: 'loss floored at zero RP', playerRp: 7, opponentRp: 1200, winnerUserId: 'u-2', delta: -7, newRp: 0 },
  ])('applies ranked RP formula correctly: $name', async ({ playerRp, opponentRp, winnerUserId, delta, newRp }) => {
    (matchesRepo.getMatch as Mock).mockResolvedValue(createCompletedRankedMatch('m-1', winnerUserId));
    (matchPlayersRepo.listMatchPlayers as Mock).mockResolvedValue([
      createPlayer('u-1', 1, 800),
      createPlayer('u-2', 2, 700),
    ]);
    (usersRepo.getById as Mock).mockImplementation(async (userId: string) => ({
      id: userId,
      is_ai: false,
    }));
    (rankedRepo.getRpChangesForMatch as Mock).mockResolvedValue([]);
    (rankedRepo.ensureProfile as Mock).mockImplementation(async (userId: string) => {
      if (userId === 'u-1') {
        return createProfile({
          user_id: 'u-1',
          rp: playerRp,
          tier: rankedService.tierFromRp(playerRp),
          placement_status: 'placed',
          placement_played: 3,
        });
      }
      return createProfile({
        user_id: 'u-2',
        rp: opponentRp,
        tier: rankedService.tierFromRp(opponentRp),
        placement_status: 'placed',
        placement_played: 3,
      });
    });
    (rankedRepo.applySettlement as Mock).mockResolvedValue(undefined);

    const outcome = await rankedService.settleCompletedRankedMatch('m-1');
    const userOutcome = outcome?.byUserId['u-1'];
    expect(userOutcome).toBeDefined();
    expect(userOutcome?.deltaRp).toBe(delta);
    expect(userOutcome?.newRp).toBe(newRp);
  });

  it('settles a drawn shootout: +10 RP and 475 coins for BOTH, result draw, streaks untouched, placement counted', async () => {
    (matchesRepo.getMatch as Mock).mockResolvedValue(
      createCompletedRankedMatch('m-1', null, undefined, 'draw')
    );
    (matchPlayersRepo.listMatchPlayers as Mock).mockResolvedValue([
      createPlayer('u-1', 1, 900, 9, 1, 3),
      createPlayer('u-2', 2, 700, 7, 1, 3),
    ]);
    (usersRepo.getById as Mock).mockImplementation(async (userId: string) => ({
      id: userId,
      is_ai: false,
    }));
    (rankedRepo.getRpChangesForMatch as Mock).mockResolvedValue([]);
    (rankedRepo.ensureProfile as Mock).mockImplementation(async (userId: string) => createProfile({
      user_id: userId,
      rp: userId === 'u-1' ? 1000 : 1500,
      tier: rankedService.tierFromRp(userId === 'u-1' ? 1000 : 1500),
      placement_status: userId === 'u-1' ? 'placed' : 'in_progress',
      placement_played: userId === 'u-1' ? 3 : 1,
      current_win_streak: 3,
    }));
    (rankedRepo.applySettlement as Mock).mockResolvedValue(undefined);

    const outcome = await rankedService.settleCompletedRankedMatch('m-1');

    expect(outcome).not.toBeNull();
    expect(outcome?.byUserId['u-1']).toMatchObject({ deltaRp: 10, newRp: 1010, coinsAwarded: 475, result: 'draw' });
    expect(outcome?.byUserId['u-2']).toMatchObject({ deltaRp: 10, newRp: 1510, coinsAwarded: 475, result: 'draw' });
    const entries = (rankedRepo.applySettlement as Mock).mock.calls[0]?.[0] as Array<{
      profile: { userId: string; currentWinStreak: number; placementPlayed: number; placementWins: number };
      change: { result: string; deltaRp: number };
      coinsAwarded: number;
    }>;
    expect(entries.map((e) => e.change.result)).toEqual(['draw', 'draw']);
    expect(entries.map((e) => e.profile.currentWinStreak)).toEqual([3, 3]);
    expect(entries.find((e) => e.profile.userId === 'u-2')?.profile).toMatchObject({ placementPlayed: 2, placementWins: 0 });
  });

  it.each([
    { how: 'goals', loser: 100 },
    { how: 'forfeit', loser: undefined }, // whoever walked out earns nothing
  ])('Season 3 pay: the flat ranked amount under the day\'s allowance, never 700/250 ($how)', async ({ how, loser }) => {
    setRewardsEnabledForTests(true);
    try {
      (matchesRepo.getMatch as Mock).mockResolvedValue(createCompletedRankedMatch('m-1', 'u-1', undefined, how as 'goals'));
      (matchPlayersRepo.listMatchPlayers as Mock).mockResolvedValue([createPlayer('u-1', 1, 900, 9, 2, 0), createPlayer('u-2', 2, 700, 7, 1, 0)]);
      (usersRepo.getById as Mock).mockImplementation(async (userId: string) => ({ id: userId, is_ai: false }));
      (rankedRepo.getRpChangesForMatch as Mock).mockResolvedValue([]);
      (rankedRepo.ensureProfile as Mock).mockImplementation(async (userId: string) => createProfile({ user_id: userId, rp: 1200, tier: rankedService.tierFromRp(1200), placement_status: 'placed', placement_played: 3 }));
      // The settlement's transaction says what the allowance let through: here the winner's 100, the loser's day was full.
      (rankedRepo.applySettlement as Mock).mockImplementation(async (_entries: unknown, _at: unknown, onCoins: (userId: string, coins: number) => void) => { onCoins('u-1', 100); return new Set(['u-1', 'u-2']); });
      const outcome = await rankedService.settleCompletedRankedMatch('m-1');
      const entries = (rankedRepo.applySettlement as Mock).mock.calls[0]?.[0] as Array<{ change: { userId: string }; coinsAwarded: number; allowanceCoins?: number }>;
      expect(entries.map((e) => e.coinsAwarded)).toEqual([0, 0]);
      expect(entries.find((e) => e.change.userId === 'u-1')?.allowanceCoins).toBe(100);
      expect(entries.find((e) => e.change.userId === 'u-2')?.allowanceCoins).toBe(loser);
      expect(outcome?.byUserId['u-1']?.coinsAwarded).toBe(100);
      expect(outcome?.byUserId['u-2']?.coinsAwarded).toBe(0);
    } finally {
      setRewardsEnabledForTests(null);
    }
  });

  it.each([
    { name: 'opponent forfeits while winner leads 2-0', winnerGoals: 2, loserGoals: 0, winnerRp: 1200, loserRp: 1200, expectedDelta: 65 }, // +50 + 15
    // Signed-margin guard: the forfeit winner was BEHIND on goals (1-3) when the
    // opponent quit → margin is negative → NO bonus, flat +50. (A |margin| bonus
    // would have wrongly paid +65 here.)
    { name: 'opponent forfeits while winner trails 1-3', winnerGoals: 1, loserGoals: 3, winnerRp: 1200, loserRp: 1200, expectedDelta: 50 },
  ])('awards forfeit-win RP like a regular win at the frozen score: $name', async ({ winnerGoals, loserGoals, winnerRp, loserRp, expectedDelta }) => {
    // u-2 is the WINNER (the forfeiter is u-1, the absent player). A dominant
    // lead when the opponent quits earns the forfeit-win base + the margin bonus.
    (matchesRepo.getMatch as Mock).mockResolvedValue(
      createCompletedRankedMatch('m-1', 'u-2', undefined, 'forfeit')
    );
    (matchPlayersRepo.listMatchPlayers as Mock).mockResolvedValue([
      createPlayer('u-1', 1, 200, 2, loserGoals, 0),  // forfeiter (loser)
      createPlayer('u-2', 2, 900, 8, winnerGoals, 0), // winner, leads by margin
    ]);
    (usersRepo.getById as Mock).mockImplementation(async (userId: string) => ({ id: userId, is_ai: false }));
    (rankedRepo.getRpChangesForMatch as Mock).mockResolvedValue([]);
    (rankedRepo.ensureProfile as Mock).mockImplementation(async (userId: string) => {
      const rp = userId === 'u-2' ? winnerRp : loserRp;
      return createProfile({
        user_id: userId,
        rp,
        tier: rankedService.tierFromRp(rp),
        placement_status: 'placed',
        placement_played: 3,
      });
    });
    (rankedRepo.applySettlement as Mock).mockResolvedValue(undefined);

    const outcome = await rankedService.settleCompletedRankedMatch('m-1');
    const winnerOutcome = outcome?.byUserId['u-2'];
    const loserOutcome = outcome?.byUserId['u-1'];
    expect(winnerOutcome).toBeDefined();
    expect(winnerOutcome?.newRp).toBe(winnerRp + expectedDelta); // a win → RP goes up by the delta
    expect(winnerOutcome?.deltaRp).toBe(expectedDelta);
    expect(loserOutcome?.deltaRp).toBe(-50);
  });

  it('returns null for completed ranked match without winner_user_id', async () => {
    (matchesRepo.getMatch as Mock).mockResolvedValue(createCompletedRankedMatch('m-1', null));
    (matchPlayersRepo.listMatchPlayers as Mock).mockResolvedValue([
      createPlayer('u-1', 1, 800),
      createPlayer('u-2', 2, 700),
    ]);
    (usersRepo.getById as Mock).mockImplementation(async (userId: string) => ({
      id: userId,
      is_ai: false,
    }));
    (rankedRepo.getRpChangesForMatch as Mock).mockResolvedValue([]);

    const outcome = await rankedService.settleCompletedRankedMatch('m-1');

    expect(outcome).toBeNull();
    expect(rankedRepo.ensureProfile).not.toHaveBeenCalled();
    expect(rankedRepo.applySettlement).not.toHaveBeenCalled();
  });

  it('settles null-winner forfeit as losses for both ranked players', async () => {
    (matchesRepo.getMatch as Mock).mockResolvedValue(
      createCompletedRankedMatch('m-1', null, undefined, 'forfeit')
    );
    (matchPlayersRepo.listMatchPlayers as Mock).mockResolvedValue([
      createPlayer('u-1', 1, 800),
      createPlayer('u-2', 2, 700),
    ]);
    (usersRepo.getById as Mock).mockImplementation(async (userId: string) => ({
      id: userId,
      is_ai: false,
    }));
    (rankedRepo.getRpChangesForMatch as Mock).mockResolvedValue([]);
    (rankedRepo.ensureProfile as Mock).mockImplementation(async (userId: string) =>
      createProfile({
        user_id: userId,
        rp: 1200,
        tier: rankedService.tierFromRp(1200),
        placement_status: 'placed',
        placement_played: 3,
      })
    );
    (rankedRepo.applySettlement as Mock).mockResolvedValue(undefined);

    const outcome = await rankedService.settleCompletedRankedMatch('m-1');

    expect(outcome?.byUserId['u-1']?.deltaRp).toBe(-50);
    expect(outcome?.byUserId['u-2']?.deltaRp).toBe(-50);
    expect(rankedRepo.applySettlement).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          change: expect.objectContaining({ userId: 'u-1', result: 'loss' }),
        }),
        expect.objectContaining({
          change: expect.objectContaining({ userId: 'u-2', result: 'loss' }),
        }),
      ]),
      // Live settlement passes no backdated timestamp (burn-in-only seam).
      undefined,
      expect.any(Function),
    );
  });

  it('uses pre-existing rp changes (idempotent read path) without reapplying settlement', async () => {
    (matchesRepo.getMatch as Mock).mockResolvedValue(createCompletedRankedMatch('m-1', 'u-1'));
    (matchPlayersRepo.listMatchPlayers as Mock).mockResolvedValue([
      createPlayer('u-1', 1, 900),
      createPlayer('u-2', 2, 800),
    ]);
    (usersRepo.getById as Mock).mockImplementation(async (userId: string) => ({
      id: userId,
      is_ai: false,
    }));

    const existingRows: RankedRpChangeRow[] = [
      {
        id: 'c-1',
        match_id: 'm-1',
        user_id: 'u-1',
        opponent_user_id: 'u-2',
        opponent_is_ai: false,
        old_rp: 1200,
        delta_rp: 25,
        new_rp: 1225,
        result: 'win',
        is_placement: false,
        placement_game_no: null,
        placement_anchor_rp: null,
        placement_perf_score: null,
        calculation_method: 'ranked_formula',
        created_at: NOW_ISO,
      },
      {
        id: 'c-2',
        match_id: 'm-1',
        user_id: 'u-2',
        opponent_user_id: 'u-1',
        opponent_is_ai: false,
        old_rp: 1200,
        delta_rp: -25,
        new_rp: 1175,
        result: 'loss',
        is_placement: false,
        placement_game_no: null,
        placement_anchor_rp: null,
        placement_perf_score: null,
        calculation_method: 'ranked_formula',
        created_at: NOW_ISO,
      },
    ];
    (rankedRepo.getRpChangesForMatch as Mock).mockResolvedValue(existingRows);
    (rankedRepo.getProfilesByUserIds as Mock).mockResolvedValue([
      createProfile({
        user_id: 'u-1',
        rp: 1225,
        tier: rankedService.tierFromRp(1225),
        placement_status: 'placed',
        placement_played: 3,
      }),
      createProfile({
        user_id: 'u-2',
        rp: 1175,
        tier: rankedService.tierFromRp(1175),
        placement_status: 'placed',
        placement_played: 3,
      }),
    ]);
    (rankedRepo.applySettlement as Mock).mockResolvedValue(undefined);

    const outcome = await rankedService.settleCompletedRankedMatch('m-1');
    expect(outcome).toBeDefined();
    expect(outcome?.isPlacement).toBe(false);
    expect(outcome?.byUserId['u-1']?.deltaRp).toBe(25);
    expect(outcome?.byUserId['u-2']?.deltaRp).toBe(-25);
    expect(rankedRepo.applySettlement).not.toHaveBeenCalled();
    expect(rankedRepo.ensureProfile).not.toHaveBeenCalled();
  });
});
