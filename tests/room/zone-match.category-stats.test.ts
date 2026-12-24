import { describe, expect, it, vi } from 'vitest';
import { answerTag } from '../../src/modules/room/games/zone-match/zone-match.answer-check.js';
import {
  applyCommand, categoryTally, seatsChanged, startMatch, tick, viewOf, zoneMatchPackSchema, type ZoneMatchContent, type ZoneMatchState,
} from '../../src/modules/room/games/zone-match/zone-match.engine.js';
import { zoneMatchRoomEngine } from '../../src/modules/room/games/zone-match/zone-match.room.js';

vi.mock('../../src/db/index.js', () => ({ sql: {} }));
const { recordCategoryStats } = await import('../../src/modules/room/room.category-stats.js');

// Invented content only (the repo is public): made-up categories, questions and numbers.
const text = (t: string) => ({ en: t, es: t });
const categories = Array.from({ length: 12 }, (_, i) => ({ id: `cat${i}`, name: text(`Category ${i}`), imageUrl: null, icon: null }));
const mcqs = categories.flatMap((c) =>
  Array.from({ length: 10 }, (_, n) => ({ id: `${c.id}-q${n}`, categoryId: c.id, prompt: text(`Question ${n} of ${c.id}`), options: [text('a'), text('b'), text('c'), text('d')], correctIndex: n % 4 })),
);
const content: ZoneMatchContent = zoneMatchPackSchema.parse({
  seed: 777,
  categories,
  mcqs,
  fallback: mcqs.slice(0, 20).map((q) => q.id),
  numerics: Array.from({ length: 8 }, (_, i) => ({ id: `n${i}`, prompt: text(`Invented number ${i}?`), unit: text('units'), value: 10 + i * 7, step: 1, precision: 0 })),
  rules: { counters: false, downsides: false, attackerWinsTies: false, energy: false, hiddenLoadouts: false, bicycle: 'comeback' },
});

/** Both seats play from their own views; `answers(seat)` says whether that seat answers right (null: never answers). */
function play(answers: (seat: number) => boolean | null, limit = 4000): ZoneMatchState {
  let s = startMatch(2, content, 0);
  let now = 0;
  for (let i = 0; i < limit && s.phase !== 'over' && s.phase !== 'cancelled'; i += 1) {
    let acted = false;
    for (const seat of [0, 1]) {
      const m = viewOf(s, content, seat, 'en').match;
      let r: ReturnType<typeof applyCommand> | null = null;
      if (m.stage === 'play' && m.battleStep === 'category' && m.possession.attacker === 'player') {
        const open = m.categories.player.find((c) => !m.usedCategories.player.includes(c.id));
        if (open) r = applyCommand(s, content, seat, { type: 'category', round: m.round, categoryId: open.id }, now);
      } else if (m.stage === 'play' && m.battleStep === 'cards' && m.choice.player === undefined) {
        r = applyCommand(s, content, seat, { type: 'card', duel: m.duelNo, card: null }, now);
      } else if ((m.stage === 'play' || m.stage === 'shootout') && m.battleStep === 'mcq' && m.mcq && m.mcq.answers.player === null && answers(seat) !== null) {
        const q = content.mcqs.find((x) => x.id === s.match.mcq!.question.id)!;
        const index = answers(seat) ? q.correctIndex : (q.correctIndex + 1) % 4;
        r = applyCommand(s, content, seat, { type: 'answer', key: m.mcq.key, index }, m.mcq.startedAt + 200 + seat * 100);
      } else if (m.numeric && !m.numeric.result && m.numeric.guesses.player.value === null) {
        r = applyCommand(s, content, seat, { type: 'guess', key: m.numeric.key, value: 20 + seat }, now);
      }
      if (r && !r.error) { s = r.state; acted = true; }
    }
    if (!acted) {
      now = Math.max(now + 1, s.deadline);
      s = tick(s, content, now);
    }
  }
  return s;
}

const totals = (s: ZoneMatchState, seat: number) =>
  categoryTally(s).filter((t) => t.seat === seat).reduce((a, t) => ({ answered: a.answered + t.answered, correct: a.correct + t.correct }), { answered: 0, correct: 0 });

describe('zone match category tally', () => {
  it('counts every duel question each seat answered, by the question’s own category', () => {
    const end = play((seat) => seat === 0);
    expect(end.phase).toBe('over');
    const logged = (side: 'player' | 'opponent') => end.match.answerLog[side].filter((m) => m !== null).length;
    expect(end.match.shootout).toBeNull();
    expect(totals(end, 0)).toEqual({ answered: logged('player'), correct: logged('player') });
    expect(totals(end, 1)).toEqual({ answered: logged('opponent'), correct: 0 });
    expect(totals(end, 0).answered).toBeGreaterThan(0);
    const ids = new Set(categories.map((c) => c.id));
    expect(categoryTally(end).every((t) => ids.has(t.categoryId))).toBe(true);
    expect(zoneMatchRoomEngine.categoryStats!(end)).toEqual(categoryTally(end));
  });

  it('never counts the number questions (both right every time: duels go to numbers)', () => {
    const end = play(() => true);
    const logged = end.match.answerLog.player.filter((m) => m !== null).length;
    const kicks = end.match.shootout?.kicks.length ?? 0;
    expect(end.match.usedNumericIds.length).toBeGreaterThan(0);
    // Every settled MCQ (duels, then any penalties) once, numbers never.
    expect(totals(end, 0)).toEqual({ answered: logged + kicks, correct: logged + kicks });
    expect(totals(end, 1)).toEqual({ answered: logged + kicks, correct: logged + kicks });
  });

  it('a seat that never answers has no counts; penalties are counted when a level match goes to them', () => {
    const end = play((seat) => (seat === 0 ? false : null));
    expect(categoryTally(end).filter((t) => t.seat === 1)).toEqual([]);
    const kicks = end.match.shootout?.kicks.length ?? 0;
    const logged = end.match.answerLog.player.filter((m) => m !== null).length;
    // The silent seat is idled out mid-shootout: seat 0's answer already locked counts too, on the open question or at its reveal.
    const open = (end.match.battleStep === 'mcq' || end.match.battleStep === 'mcqReveal') && end.match.mcq?.answers.player !== null ? 1 : 0;
    expect(end.end?.reason).toBe('idle');
    expect(totals(end, 0)).toEqual({ answered: logged + kicks + open, correct: 0 });
    expect(kicks).toBeGreaterThan(0);
  });

  it('a forfeit before the reveal still counts the answers already locked in, once', () => {
    let s = startMatch(2, content, 0);
    let now = 0;
    // To the first question: both seats pass on cards and the attacker picks a category.
    for (let i = 0; i < 400 && !(s.match.battleStep === 'mcq' && s.match.mcq); i += 1) {
      let acted = false;
      for (const seat of [0, 1]) {
        const m = viewOf(s, content, seat, 'en').match;
        let r: ReturnType<typeof applyCommand> | null = null;
        if (m.stage === 'play' && m.battleStep === 'category' && m.possession.attacker === 'player') {
          r = applyCommand(s, content, seat, { type: 'category', round: m.round, categoryId: m.categories.player[0].id }, now);
        } else if (m.stage === 'play' && m.battleStep === 'cards' && m.choice.player === undefined) {
          r = applyCommand(s, content, seat, { type: 'card', duel: m.duelNo, card: null }, now);
        }
        if (r && !r.error) { s = r.state; acted = true; }
      }
      if (!acted) { now = Math.max(now + 1, s.deadline); s = tick(s, content, now); }
    }
    // The open question brings each seat a check its right option alone matches, never the answer; gone once it is locked.
    const right = s.match.mcq!.question.correctIndex;
    for (const seat of [0, 1]) {
      const view = viewOf(s, content, seat, 'en');
      expect(view.match.mcq!.question.correctIndex).toBe(-1);
      expect(view.tapCheck!.key).toBe(s.match.mcq!.key);
      expect([0, 1, 2, 3].filter((o) => answerTag(view.tapCheck!.salt, o) === view.tapCheck!.tag)).toEqual([right]);
      // A page from before the reading time must find nothing to judge a tap with: it could try options that don't count.
      expect(view).not.toHaveProperty('answerCheck');
    }
    const locked = applyCommand(s, content, 0, { type: 'answer', key: s.match.mcq!.key, index: right }, s.match.mcq!.startedAt).state;
    expect(viewOf(locked, content, 0, 'en').tapCheck).toBeUndefined();
    const q = content.mcqs.find((x) => x.id === s.match.mcq!.question.id)!;
    s = applyCommand(s, content, 0, { type: 'answer', key: s.match.mcq!.key, index: q.correctIndex }, s.match.mcq!.startedAt + 300).state;
    const left = seatsChanged(s, [{ seat: 1, change: 'leave' }]);
    expect(left.phase).toBe('over');
    expect(categoryTally(left)).toEqual([{ seat: 0, categoryId: q.categoryId, answered: 1, correct: 1 }]);
    // An ended match takes no more steps: nothing is counted twice.
    expect(seatsChanged(left, [{ seat: 0, change: 'leave' }])).toBe(left);
    expect(tick(left, content, now + 60_000)).toBe(left);
  });

  it('a state from before the tally existed reports nothing', () => {
    const end = play((seat) => seat === 0);
    expect(categoryTally({ ...end, tally: undefined })).toEqual([]);
  });
});

describe('recordCategoryStats', () => {
  const seat = (user: string, n: number | null, extra: Record<string, unknown> = {}) =>
    ({ user_id: user, seat: n, admitted: n !== null, is_guest: false, is_ai: false, ...extra }) as never;

  /** A transaction whose savepoint records each statement's values; the receipt insert returns `fresh`. */
  function fakeTx(fresh: boolean, fail = false) {
    const calls: unknown[][] = [];
    const sp = (strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push(values);
      if (fail) return Promise.reject(new Error('boom'));
      return Promise.resolve(strings.join('').includes('user_category_stat_receipts') ? (fresh ? [{ match_id: 'm' }] : []) : []);
    };
    return { calls, tx: { savepoint: async (fn: (s: unknown) => Promise<unknown>) => fn(sp) } as never };
  }

  it('writes human seats only, once per match', async () => {
    const { calls, tx } = fakeTx(true);
    await recordCategoryStats(tx, 'm1', 'zone_match', [seat('human', 0), seat('bot', 1, { is_ai: true }), seat('out', null)], [
      { seat: 0, categoryId: 'cat1', answered: 3, correct: 2 },
      { seat: 1, categoryId: 'cat1', answered: 4, correct: 4 },
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(['zone_match', ['human'], ['cat1'], [3], [2]]);
  });

  it('skips guests, and adds nothing when the match already has its receipt', async () => {
    const guest = fakeTx(true);
    await recordCategoryStats(guest.tx, 'm2', 'zone_match', [seat('g', 0, { is_guest: true })], [{ seat: 0, categoryId: 'c', answered: 1, correct: 1 }]);
    // Nothing to count: the receipt alone (the recovery sweep never looks at this match again).
    expect(guest.calls).toEqual([['m2']]);
    const again = fakeTx(false);
    await recordCategoryStats(again.tx, 'm3', 'zone_match', [seat('human', 0)], [{ seat: 0, categoryId: 'c', answered: 1, correct: 1 }]);
    expect(again.calls).toHaveLength(1);
  });

  it('a failing write never fails the match ending', async () => {
    const { tx } = fakeTx(true, true);
    await expect(recordCategoryStats(tx, 'm4', 'zone_match', [seat('human', 0)], [{ seat: 0, categoryId: 'c', answered: 1, correct: 0 }])).resolves.toBe(false);
  });
});
