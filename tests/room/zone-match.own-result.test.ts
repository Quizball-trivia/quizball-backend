import { describe, expect, it } from 'vitest';
import {
  applyCommand, engineContent, startMatch, tick, toldOf, viewOf, zoneMatchPackSchema,
  type ZoneMatchContent, type ZoneMatchState,
} from '../../src/modules/room/games/zone-match/zone-match.engine.js';
import { IDLE, reducer, type MatchState } from '../../src/modules/room/games/zone-match/engine/zoneMatch.machine.js';
import { HIDDEN_ANSWER, seatView } from '../../src/modules/room/games/zone-match/engine/zoneMatch.view.js';
import { withRandom } from '../../src/modules/room/games/zone-match/engine/zoneMatch.random.js';

// Invented content only (the repo is public): made-up categories, questions and numbers.
const text = (t: string) => ({ en: t });
const categories = Array.from({ length: 12 }, (_, i) => ({ id: `cat${i}`, name: text(`Category ${i}`), imageUrl: null, icon: null }));
const mcqs = categories.flatMap((c) =>
  Array.from({ length: 10 }, (_, n) => ({ id: `${c.id}-q${n}`, categoryId: c.id, prompt: text(`Made-up ${n} of ${c.id}`), options: [text('a'), text('b'), text('c'), text('d')], correctIndex: n % 4 })),
);
const content: ZoneMatchContent = zoneMatchPackSchema.parse({
  seed: 4242,
  categories,
  mcqs,
  fallback: mcqs.slice(0, 20).map((q) => q.id),
  numerics: Array.from({ length: 8 }, (_, i) => ({ id: `n${i}`, prompt: text(`Invented number ${i}?`), unit: text('units'), value: 10 + i * 7, step: 1, precision: 0 })),
  rules: { counters: false, downsides: false, attackerWinsTies: false, energy: false, hiddenLoadouts: false, bicycle: 'comeback' },
});
const machineContent = engineContent(content);

const RIGHT = 1;
const question = (stage: 'play' | 'shootout', played: MatchState['played'] = { player: [], opponent: [] }): MatchState => ({
  ...IDLE,
  stage,
  battleStep: 'mcq',
  duelNo: 3,
  advanceAt: 12_000,
  deck: { player: played.player, opponent: played.opponent },
  played,
  shootout: stage === 'shootout' ? { opener: 'player', kicks: [], step: 'mcq', winner: null, goal: 'left' } : null,
  mcq: {
    key: 7,
    question: { id: 'q', prompt: '', options: ['', '', '', ''], correctIndex: RIGHT, categoryId: 'cat0' },
    categoryName: '',
    offCategory: false,
    answers: { player: null, opponent: null },
    answeredAt: { player: null, opponent: null },
    firstMiss: { player: null, opponent: null },
    startedAt: 0,
    deadline: 12_000,
    hidden: { player: [], opponent: [] },
    hiddenAt: { player: null, opponent: null },
  },
});
const answer = (s: MatchState, side: 'player' | 'opponent', index: number, now = 1000) => withRandom(5, () => reducer(s, { type: 'ANSWER', side, index, now }));

describe("a seat's own answer result before the reveal", () => {
  for (const stage of ['play', 'shootout'] as const) {
    describe(stage, () => {
      it('nothing before the seat has locked: no result, no right answer', () => {
        const s = question(stage);
        for (const seat of ['player', 'opponent'] as const) {
          expect(seatView(s, seat).state.mcq!.mine).toBeUndefined();
          expect(seatView(s, seat).state.mcq!.question.correctIndex).toBe(HIDDEN_ANSWER);
        }
      });

      it('the locked seat gets right / wrong at once, never the right option itself', () => {
        const right = answer(question(stage), 'player', RIGHT);
        const wrong = answer(question(stage), 'player', 3);
        expect(seatView(right, 'player').state.mcq!.mine).toBe('correct');
        expect(seatView(wrong, 'player').state.mcq!.mine).toBe('wrong');
        // Wrong: the right option still waits for the reveal.
        expect(seatView(wrong, 'player').state.mcq!.question.correctIndex).toBe(HIDDEN_ANSWER);
        expect(seatView(right, 'player').state.mcq!.question.correctIndex).toBe(HIDDEN_ANSWER);
      });

      it('the other seat hears right or wrong and the time at once, and nothing about which option', () => {
        const right = answer(question(stage), 'player', RIGHT);
        const wrong = answer(question(stage), 'player', 3);
        const theirs = (s: MatchState) => seatView(s, 'opponent');
        expect(theirs(right).state.mcq!.mine).toBeUndefined();
        expect(theirs(right).opponentAnswered).toBe(true);
        expect(theirs(question(stage)).opponentResult).toBeNull();
        expect(theirs(right).opponentResult).toEqual({ right: true, ms: 1000 });
        expect(theirs(wrong).opponentResult).toEqual({ right: false, ms: 1000 });
        // Two different wrong options look the same, and apart from the result so does a right one.
        expect(JSON.stringify(theirs(answer(question(stage), 'player', 2)))).toBe(JSON.stringify(theirs(wrong)));
        expect(JSON.stringify(theirs(right).state)).toBe(JSON.stringify(theirs(wrong).state));
        // The moment they lock too there is nothing left to hide: both taps and the right answer show at once.
        const both = answer(right, 'opponent', 2, 1500);
        for (const seat of ['player', 'opponent'] as const) {
          const shown = seatView(both, seat).state.mcq!;
          expect(shown.mine).toBeUndefined();
          expect(shown.answers).toEqual(seat === 'player' ? { player: RIGHT, opponent: 2 } : { player: 2, opponent: RIGHT });
          expect(shown.question.correctIndex).toBe(RIGHT);
        }
      });
    });
  }

  it('Second Ball: the first miss shows as wrong at once and the retry still goes in', () => {
    const s = question('play', { player: ['second-ball'], opponent: [] });
    const missed = answer(s, 'player', 2);
    const mine = seatView(missed, 'player').state.mcq!;
    // Still open: the miss is the seat's own firstMiss, no locked result, no right answer.
    expect(missed.mcq!.answers.player).toBeNull();
    expect(mine.firstMiss.player).toBe(2);
    expect(mine.mine).toBeUndefined();
    expect(mine.question.correctIndex).toBe(HIDDEN_ANSWER);
    // The other seat cannot tell a miss happened.
    expect(JSON.stringify(seatView(missed, 'opponent'))).toBe(JSON.stringify(seatView(s, 'opponent')));
    // The retry locks and gets its own result.
    const retried = answer(missed, 'player', RIGHT, 2000);
    expect(seatView(retried, 'player').state.mcq!.mine).toBe('correct');
    const retriedWrong = answer(missed, 'player', 3, 2000);
    expect(seatView(retriedWrong, 'player').state.mcq!.mine).toBe('wrong');
    expect(seatView(retriedWrong, 'player').state.mcq!.question.correctIndex).toBe(HIDDEN_ANSWER);
    expect(JSON.stringify(seatView(retried, 'opponent').state)).toBe(JSON.stringify(seatView(retriedWrong, 'opponent').state));
    expect(seatView(missed, 'opponent').opponentResult).toBeNull();
  });

  it('at the reveal everything shows and the view-only flag is gone', () => {
    // Only one of them answered: the clock runs out.
    const locked = answer(question('play'), 'player', RIGHT);
    const revealed = withRandom(6, () => reducer(locked, { type: 'ADVANCE', content: machineContent, now: 12_000 }));
    expect(revealed.battleStep).toBe('mcqReveal');
    for (const seat of ['player', 'opponent'] as const) {
      expect(seatView(revealed, seat).state.mcq!.question.correctIndex).toBe(RIGHT);
      expect(seatView(revealed, seat).state.mcq!.mine).toBeUndefined();
    }
  });

  it('through the room adapter: only the answering seat gets its result', () => {
    let s: ZoneMatchState = startMatch(2, content, 0);
    s = applyCommand(s, content, 0, { type: 'loadout', cards: [] }, 0).state;
    s = applyCommand(s, content, 1, { type: 'loadout', cards: [] }, 0).state;
    let now = 0;
    for (let i = 0; i < 300 && !(s.match.stage === 'play' && s.match.battleStep === 'mcq'); i += 1) {
      const m = s.match;
      if (m.stage === 'draft' && m.draft) {
        now = Math.max(now + 1, s.deadline);
        s = tick(s, content, now);
        continue;
      }
      if (m.stage === 'play' && m.battleStep === 'category') {
        const seat = m.possession.attacker === 'player' ? 0 : 1;
        const v = viewOf(s, content, seat, 'en');
        const open = v.match.categories.player.find((c) => !v.match.usedCategories.player.includes(c.id))!;
        s = applyCommand(s, content, seat, { type: 'category', round: m.round, categoryId: open.id }, now).state;
        continue;
      }
      now = Math.max(now + 1, s.deadline);
      s = tick(s, content, now);
    }
    expect(s.match.battleStep).toBe('mcq');
    const key = s.match.mcq!.key;
    const right = mcqs.find((q) => q.id === s.match.mcq!.question.id)!.correctIndex;
    const at = s.match.mcq!.startedAt + 500;
    const afterRight = applyCommand(s, content, 1, { type: 'answer', key, index: right }, at).state;
    const afterWrong = applyCommand(s, content, 1, { type: 'answer', key, index: (right + 1) % 4 }, at).state;
    expect(viewOf(afterRight, content, 1, 'en').match.mcq!.mine).toBe('correct');
    expect(viewOf(afterWrong, content, 1, 'en').match.mcq!.mine).toBe('wrong');
    for (const v of [viewOf(afterRight, content, 1, 'en'), viewOf(afterWrong, content, 1, 'en')]) expect(v.match.mcq!.question.correctIndex).toBe(HIDDEN_ANSWER);
    const other = (x: ZoneMatchState) => viewOf(x, content, 0, 'en');
    expect(other(afterRight).match.mcq!.mine).toBeUndefined();
    expect(other(afterRight).opponentAnswered).toBe(true);
    expect(other(afterRight).opponentResult).toEqual({ right: true, ms: 500 });
    expect(other(afterWrong).opponentResult).toEqual({ right: false, ms: 500 });
    expect(JSON.stringify({ ...other(afterRight), opponentResult: null })).toBe(JSON.stringify({ ...other(afterWrong), opponentResult: null }));
    // What the live signal says is the same thing, and only about the question that was answered.
    expect(toldOf(afterRight, 1, { type: 'answer', key, index: right })).toEqual({ right: true, ms: 500 });
    expect(toldOf(afterRight, 1, { type: 'answer', key: key + 1, index: right })).toBeNull();
    expect(toldOf(afterRight, 0, { type: 'skip', seq: 1 })).toBeNull();
    // Nobody right: one more question, hidden from both seats as the first was, and both questions count as faced.
    const wrong = { type: 'answer' as const, key, index: (right + 1) % 4 };
    let again = applyCommand(afterWrong, content, 0, wrong, at + 100).state;
    expect(again.match.battleStep).toBe('mcqReveal');
    again = tick(again, content, again.deadline);
    expect(again.match.mcq).toMatchObject({ extra: true });
    for (const seat of [0, 1]) {
      const v = viewOf(again, content, seat, 'en');
      expect(v.match.mcq).toMatchObject({ extra: true, question: { correctIndex: HIDDEN_ANSWER }, answers: { player: null, opponent: null } });
      expect(v.opponentResult).toBeNull();
      expect(v.tapCheck?.key).toBe(again.match.mcq!.key);
    }
    // An answer sent for the first question does not count for this one.
    expect(applyCommand(again, content, 0, wrong, again.match.mcq!.startedAt + 100).error).toBe('stale');
    expect(again.faced).toBe((afterWrong.faced ?? 0) + 1);
  });
});
