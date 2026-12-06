import { describe, expect, it } from 'vitest';
import { createInitialPossessionState } from '../../src/modules/matches/matches.service.js';
import {
  parsePossessionState,
  reservedImageMcqForHalf,
} from '../../src/realtime/possession-state.js';

const RESERVED_H1 = { questionId: 'q-half1', imageUrl: 'https://cdn.example.com/h1.png' };
const RESERVED_H2 = { questionId: 'q-half2', imageUrl: 'https://cdn.example.com/h2.png' };

function stateWithReservations() {
  const state = createInitialPossessionState('ranked_sim');
  state.imageMcq = { half1: RESERVED_H1, half2: RESERVED_H2 };
  return state;
}

describe('image MCQ reservation state', () => {
  it('reservedImageMcqForHalf returns the reservation for the current half', () => {
    const state = stateWithReservations();
    expect(reservedImageMcqForHalf(state)).toEqual(RESERVED_H1);
    state.half = 2;
    expect(reservedImageMcqForHalf(state)).toEqual(RESERVED_H2);
  });

  describe('parsePossessionState', () => {
    it('round-trips valid reservations through JSON', () => {
      const state = stateWithReservations();
      const parsed = parsePossessionState(JSON.parse(JSON.stringify(state)));
      expect(parsed.imageMcq).toEqual({ half1: RESERVED_H1, half2: RESERVED_H2 });
    });

    it('preserves the explicit null marker (attempted, none available)', () => {
      const state = createInitialPossessionState('ranked_sim');
      state.imageMcq = { half1: null };
      const parsed = parsePossessionState(JSON.parse(JSON.stringify(state)));
      expect(parsed.imageMcq?.half1).toBeNull();
      expect(parsed.imageMcq?.half2).toBeUndefined();
    });
  });
});
