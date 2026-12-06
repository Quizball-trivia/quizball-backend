import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  nodeEnv: 'prod',
  trackEvent: vi.fn(),
}));

vi.mock('../../src/core/analytics.js', () => ({
  trackEvent: mocks.trackEvent,
}));

vi.mock('../../src/core/config.js', () => ({
  config: {
    get NODE_ENV() {
      return mocks.nodeEnv;
    },
  },
}));

import {
  trackRoadToGoalRunSettled,
  trackRoadToGoalRunStarted,
} from '../../src/modules/road-to-goal/road-to-goal.analytics.js';
import type { RoadToGoalRoundRow } from '../../src/modules/road-to-goal/road-to-goal.types.js';

const round: RoadToGoalRoundRow = {
  id: '11111111-1111-4111-8111-111111111111',
  user_id: '22222222-2222-4222-8222-222222222222',
  status: 'active',
  phase: 'question',
  state_version: 1,
  stake_coins: 25,
  cleared_zones: 0,
  run_questions: [],
  question_deadline_at: '2026-08-20T10:00:16.500Z',
  client_nonce: 'client-nonce',
  payout_coins: null,
  calibration_version_id: '33333333-3333-4333-8333-333333333333',
  server_seed: 'server-seed',
  commit_hash: 'commit-hash',
  commitment_version: 3,
  rules_manifest_hash: 'rules-hash',
  question_set_hash: 'question-set-hash',
  client_seed: 'client-seed',
  auto_cashout_zone: null,
  decision_deadline_at: null,
  settlement_reason: null,
  last_seen_at: '2026-08-20T10:00:00.000Z',
  created_at: '2026-08-20T10:00:00.000Z',
  updated_at: '2026-08-20T10:00:00.000Z',
  settled_at: null,
};

describe('Road to Goal analytics', () => {
  beforeEach(() => {
    mocks.nodeEnv = 'prod';
    mocks.trackEvent.mockReset();
  });

  it('tracks terminal economy and total duration without exposing answer text', () => {
    trackRoadToGoalRunSettled({
      ...round,
      status: 'cashed',
      phase: 'settled',
      cleared_zones: 4,
      payout_coins: '31.00',
      settlement_reason: 'road_to_goal_cashout',
      settled_at: '2026-08-20T10:00:42.000Z',
      updated_at: '2026-08-20T10:00:42.000Z',
    });

    expect(mocks.trackEvent).toHaveBeenCalledWith(
      'road_to_goal_run_settled',
      round.user_id,
      expect.objectContaining({
        result: 'cashed',
        payout_coins: 31,
        net_coins: 6,
        payout_multiplier: 1.24,
        cleared_zones: 4,
        run_duration_ms: 42_000,
      }),
    );
  });

  it('never emits Road to Goal events from staging or local', () => {
    mocks.nodeEnv = 'staging';
    trackRoadToGoalRunStarted(round);
    mocks.nodeEnv = 'local';
    trackRoadToGoalRunSettled({ ...round, status: 'lost' });

    expect(mocks.trackEvent).not.toHaveBeenCalled();
  });
});
