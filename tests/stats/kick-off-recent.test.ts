import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/db/index.js', () => ({ sql: vi.fn() }));
vi.mock('../../src/modules/rank/rank.db.js', () => ({ rankLayerReady: vi.fn(async () => true) }));

import { kickOffRecentRow, type KickOffRoomRow } from '../../src/modules/stats/kick-off.repo.js';

const ME = '00000000-0000-0000-0000-0000000000a1';
const GUEST = '00000000-0000-0000-0000-0000000000a2';
const RIVAL = '00000000-0000-0000-0000-0000000000b1';

const seat = (userId: string, points: number, place: number, over: object = {}) => ({ userId, points, place, roundWins: 0, withdrawn: false, ...over });
const room = (over: Partial<KickOffRoomRow> = {}): KickOffRoomRow => ({
  match_id: '00000000-0000-0000-0000-0000000000c1', started_at: '2026-12-21T10:00:00.000Z', ended_at: '2026-12-21T10:06:00.000Z',
  seat_user_id: ME, seat_place: 1, standings: [seat(ME, 2, 1), seat(RIVAL, 1, 2)], sides: null, end_reason: 'score', shootout: false, delta_rp: null, is_placement: false,
  opponent_id: RIVAL, opponent_exists: true, opponent_hidden: false, opponent_username: 'rival', opponent_avatar_url: null,
  opponent_avatar_customization: null, opponent_is_ai: false, ...over,
});

describe('kickOffRecentRow', () => {
  it('reads a ranked match from its rated outcome, with the Elo it moved', () => {
    const row = kickOffRecentRow(room({
      seat_place: 2, standings: [seat(ME, 0, 2), seat(RIVAL, 2, 1)],
      sides: [{ userId: RIVAL, result: 'win', forfeit: false }, { userId: ME, result: 'loss', forfeit: false }], delta_rp: -10, is_placement: true,
    }), ME);
    expect(row).toMatchObject({ mode: 'ranked', winner_user_id: RIVAL, player_goals: 0, opponent_goals: 2, ranked_delta_rp: -10, ranked_is_placement: true, winner_decision_method: 'goals' });
  });

  it('names a walk-out a forfeit and a guest match claimed at sign-up the member\'s own win', () => {
    const row = kickOffRecentRow(room({
      seat_user_id: GUEST, standings: [seat(GUEST, 0, 1), seat(RIVAL, 0, 2, { withdrawn: true })],
      sides: [{ userId: GUEST, result: 'win', forfeit: false }, { userId: RIVAL, result: 'loss', forfeit: true }], delta_rp: 20,
    }), ME);
    expect(row).toMatchObject({ winner_user_id: ME, winner_decision_method: 'forfeit' });
  });

  it('reads a friend match from its places: win, draw and shootout', () => {
    expect(kickOffRecentRow(room(), ME)).toMatchObject({ mode: 'friendly', winner_user_id: ME, player_goals: 2, opponent_goals: 1, ranked_delta_rp: null });
    expect(kickOffRecentRow(room({ standings: [seat(ME, 1, 1), seat(RIVAL, 1, 1)] }), ME)).toMatchObject({ winner_user_id: null, winner_decision_method: null });
    expect(kickOffRecentRow(room({ standings: [seat(ME, 1, 1, { roundWins: 3 }), seat(RIVAL, 1, 2, { roundWins: 2 })] }), ME))
      .toMatchObject({ winner_user_id: ME, player_penalty_goals: 3, opponent_penalty_goals: 2, winner_decision_method: 'penalty_goals' });
  });

  it('names an idle friend forfeit, and a scoreless shootout settled by the tiebreak', () => {
    expect(kickOffRecentRow(room({ standings: [seat(ME, 0, 1), seat(RIVAL, 0, 2)], end_reason: 'idle' }), ME)?.winner_decision_method).toBe('forfeit');
    expect(kickOffRecentRow(room({ standings: [seat(ME, 2, 1), seat(RIVAL, 2, 2)], shootout: true }), ME)?.winner_decision_method).toBe('penalty_goals');
    expect(kickOffRecentRow(room({ standings: [seat(ME, 1, 1), seat(RIVAL, 0, 2, { withdrawn: true })], end_reason: null }), ME)?.winner_decision_method).toBe('forfeit');
  });

  it('hides a deleted opponent and still counts the loss when the account is gone', () => {
    const lost = { seat_place: 2, standings: [seat(ME, 0, 2), seat(RIVAL, 1, 1)] };
    expect(kickOffRecentRow(room({ ...lost, opponent_hidden: true }), ME)).toMatchObject({ opponent_id: null, opponent_username: 'Deleted Player', opponent_avatar_url: null });
    expect(kickOffRecentRow(room({ ...lost, opponent_id: null, opponent_exists: false, opponent_username: null }), ME)?.winner_user_id).not.toBeNull();
  });

  it('leaves out a room with no result for the player', () => {
    expect(kickOffRecentRow(room({ standings: [] }), ME)).toBeNull();
    expect(kickOffRecentRow(room({ standings: [seat(ME, 0, 1)] }), ME)).toBeNull();
  });
});
