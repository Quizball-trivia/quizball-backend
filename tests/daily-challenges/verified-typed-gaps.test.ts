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

  describe('a Countdown round, once it closes', () => {
    const rules = ATTEMPT_RULES.countdown as AttemptRules;
    const group = (id: string, name: string) => ({ id, display: name, acceptedAnswers: [name] });
    const item = { id: 'r-1', prompt: 'x', answerGroups: [group('g1', 'Tarvin Quellbrook'), group('g2', 'Ezio Galterone'), group('g3', 'Pavo Galterone')] };
    const play = async (guesses: string[]) => {
      let state = rules.initialState(item) as { resolved: boolean };
      const accepted: boolean[] = [];
      for (const text of guesses) {
        const step = await rules.act(item, state, { type: 'guess', text }, {} as never);
        state = step.state as typeof state;
        accepted.push((step.feedback as { accepted: boolean }).accepted);
      }
      return { accepted, left: leftoverGaps(rules, item, { ...state, resolved: true }), open: leftoverGaps(rules, item, state), state };
    };

    it('keeps the whole words nobody could match, as they were typed', async () => {
      const { left, open } = await play(['tar', 'Tarvin Quellbrook', 'Osk', 'Oskar', 'Oskarvel', 'oskarvel', 'ze']);
      expect(left).toMatchObject([{ game: 'countdown', boardKey: 'r-1', verdict: 'miss', text: 'Oskarvel' }]);
      expect(open).toEqual([]);
      expect(leftoverGaps(ATTEMPT_RULES.careerPath as AttemptRules, item, { resolved: true })).toEqual([]);
      expect(leftoverGaps(rules, item, { resolved: true, found: [], tried: ['oskarvel'] } as never)).toEqual([]);
    });

    it('keeps nothing the game accepted, nor an answer found before and typed again', async () => {
      const { accepted, left } = await play(['Ezio Galterone', 'Galterone', 'galterone', 'Ezio', 'Ezio Galterone!', 'Pavo Galterone']);
      expect(accepted).toEqual([true, true, false, false, false, false]);
      expect(left).toEqual([]);
      // Refused while it could be two of them, taken once one of them is found.
      expect((await play(['Galterone', 'Ezio Galterone', 'Galterone']))).toMatchObject({ accepted: [false, true, true], left: [] });
    });

    it('never keeps contact details, whole or half typed', async () => {
      // Typed letter by letter, deleted again the same way: nothing refused in that round is kept.
      for (const typed of [
        ['ollo', 'ollo@', 'ollo@brindle.example', 'ollo@', 'ollo'], ['www.brindle.example'], ['+99 555 123 456'], ['555/123/456'], ['555‑123‑4567'], ['555\u0000123456'],
        ['5551234', '55512345', '5551234'],
      ]) {
        const { left, state } = await play([...typed, 'Wronginald']);
        expect(left).toEqual([]);
        expect(JSON.stringify(state)).not.toMatch(/555|ollo|example|u0000/);
        // Every guess still counts, and the round as played.
        expect(state).toMatchObject({ answered: true, tried: { length: typed.length + 1 } });
      }
      expect((await play(['Wrongi\u0000nald'])).left.map((gap) => gap.text)).toEqual(['Wronginald']);
      expect((await play(['5551234567', 'Tarvin Quellbrook'])).accepted).toEqual([false, true]);
    });
  });

  it('keeps nothing of a skip, a tap or a game that names no answers', () => {
    expect(gap('careerPath', { id: 'q-1', ...answers }, { type: 'guess', text: '  ' }, { correct: false })).toBeNull();
    expect(gap('cardDetective', { id: 'q-1', ...answers }, { type: 'reveal' }, {})).toBeNull();
    expect(gap('trueFalse', { id: 'q-1' }, { type: 'answer', value: true }, { correct: false })).toBeNull();
  });
});
