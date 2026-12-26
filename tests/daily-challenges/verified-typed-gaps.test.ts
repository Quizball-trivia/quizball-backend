import { describe, expect, it } from 'vitest';
import { ATTEMPT_RULES, type AttemptRules } from '../../src/modules/daily-challenges/verified/attempt.rules.js';
import { leftoverGaps, typedGap } from '../../src/modules/daily-challenges/verified/attempt.service.js';

// Invented universe only: the repository is public.
const answers = { acceptedAnswers: ['Tarvin Quellbrook'] };
const gap = (type: keyof typeof ATTEMPT_RULES, item: unknown, action: unknown, feedback: unknown) =>
  typedGap(ATTEMPT_RULES[type] as AttemptRules, item, action, feedback);

describe('typed answers of the dailies → content gaps', () => {
  it('keeps a refused text and an accepted one, under the question it was typed on', () => {
    for (const [type, game] of [['careerPath', 'career_path'], ['footballLogic', 'football_logic'], ['clues', 'clues'], ['cardDetective', 'card_detective']] as const) {
      const item = { id: 'q-1', ...answers };
      const guess = { type: 'guess', text: 'Kelbrok' };
      expect(gap(type, item, guess, { correct: false }), type).toMatchObject({ game, boardKey: 'q-1', verdict: 'miss', text: 'Kelbrok' });
      expect(gap(type, item, guess, { correct: true }), type).toMatchObject({ verdict: 'accepted' });
    }
  });

  it('names the shirt of a missing eleven', () => {
    const item = { id: 'xi', slots: [{ id: 's7', ...answers }] };
    expect(gap('missingXi', item, { type: 'name', slotId: 's7', text: 'Kelbrok' }, { ok: false })).toMatchObject({ game: 'missing_xi', boardKey: 'xi#s7', verdict: 'miss' });
    expect(gap('missingXi', item, { type: 'name', slotId: 'gone', text: 'Kelbrok' }, { ok: false })).toBeNull();
  });

  it('a Countdown round keeps the whole words nobody could match, once it closes', () => {
    const rules = ATTEMPT_RULES.countdown as AttemptRules;
    const item = { id: 'r-1', prompt: 'x', answerGroups: [{ id: 'g', display: 'Tarvin Quellbrook', acceptedAnswers: ['Tarvin Quellbrook'] }] };
    const state = { resolved: true, found: ['g'], tried: ['tar', 'tarvin quellbrook', 'osk', 'oskar', 'oskarvel', 'ze'] };
    expect(leftoverGaps(rules, item, state)).toMatchObject([{ game: 'countdown', boardKey: 'r-1', verdict: 'miss', text: 'oskarvel' }]);
    expect(leftoverGaps(rules, item, { ...state, resolved: false })).toEqual([]);
    expect(leftoverGaps(ATTEMPT_RULES.careerPath as AttemptRules, item, state)).toEqual([]);
  });

  it('keeps nothing of a skip, a tap or a game that names no answers', () => {
    expect(gap('careerPath', { id: 'q-1', ...answers }, { type: 'guess', text: '  ' }, { correct: false })).toBeNull();
    expect(gap('cardDetective', { id: 'q-1', ...answers }, { type: 'reveal' }, {})).toBeNull();
    expect(gap('trueFalse', { id: 'q-1' }, { type: 'answer', value: true }, { correct: false })).toBeNull();
  });
});
