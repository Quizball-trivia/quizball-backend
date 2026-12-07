import { beforeEach, describe, expect, it, vi } from 'vitest';

const analytics = vi.hoisted(() => ({
  trackEvent: vi.fn(),
  stableAnalyticsEventUuid: vi.fn((key: string) => `uuid:${key}`),
}));

vi.mock('../../src/core/analytics.js', () => analytics);

import {
  trackFootballGridMatchCompleted,
} from '../../src/core/analytics/game-events.js';

describe('Football Grid server analytics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps no-contest terminals out of completed-match conversion counts', () => {
    trackFootballGridMatchCompleted({
      userId: 'user-1',
      matchId: 'match-2',
      origin: 'code',
      opponentType: 'human',
      result: 'draw',
      completionReason: 'loading_no_show',
      startedAt: '2026-08-20T10:00:00.000Z',
      endedAt: '2026-08-20T10:00:15.000Z',
      boardId: 'board-1',
      boardVersion: 4,
      boardDifficulty: 'normal',
      turns: 0,
      claimCount: 0,
      correctAnswers: 0,
      wrongAnswers: 0,
      ambiguousAnswers: 0,
      alreadyUsedAnswers: 0,
      passes: 0,
      noActionTimeouts: 0,
      averageResponseMs: null,
      xpEarned: 0,
      coinsEarned: 0,
      tpEarned: 0,
      coinEligibilityReason: 'no_contest',
      tpEligibilityReason: 'no_contest',
    });

    expect(analytics.trackEvent).toHaveBeenCalledWith(
      'match_abandoned',
      'user-1',
      expect.objectContaining({ completion_reason: 'loading_no_show' }),
      expect.objectContaining({ uuid: 'uuid:football-grid:match_abandoned:match-2:user-1' }),
    );
  });
});
