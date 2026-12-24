import { describe, expect, it } from 'vitest';
import {
  afterOutage, applyCommand, engineContent, seatsChanged, standings, startMatch, tick, viewOf, zoneMatchPackSchema,
  type ZoneMatchContent, type ZoneMatchState,
} from '../../src/modules/room/games/zone-match/zone-match.engine.js';
import { IDLE, LATE_ANSWER_MS, reducer } from '../../src/modules/room/games/zone-match/engine/zoneMatch.machine.js';

// Invented content only (the repo is public): made-up categories, questions and numbers.
const text = (t: string) => ({ en: t, es: t });
const categories = Array.from({ length: 12 }, (_, i) => ({ id: `cat${i}`, name: text(`Category ${i}`), imageUrl: null, icon: null }));
const mcqs = categories.flatMap((c) =>
  Array.from({ length: 10 }, (_, n) => ({ id: `${c.id}-q${n}`, categoryId: c.id, prompt: text(`Question ${n} of ${c.id}`), options: [text('a'), text('b'), text('c'), text('d')], correctIndex: n % 4 })),
);
const content: ZoneMatchContent = zoneMatchPackSchema.parse({
  seed: 12345,
  categories,
  mcqs,
  fallback: mcqs.slice(0, 20).map((q) => q.id),
  numerics: Array.from({ length: 8 }, (_, i) => ({ id: `n${i}`, prompt: text(`Invented number ${i}?`), unit: text('units'), value: 10 + i * 7, step: 1, precision: 0 })),
  rules: { counters: false, downsides: false, attackerWinsTies: false, energy: false, hiddenLoadouts: false, bicycle: 'comeback' },
});

/** Both seats act on their own views (as clients would), the clock ticks between. */
function play(s0: ZoneMatchState, answers: (seat: number, correct: boolean) => boolean, limit = 3000): ZoneMatchState {
  let s = s0;
  let now = 0;
  for (let i = 0; i < limit && s.phase !== 'over' && s.phase !== 'cancelled'; i += 1) {
    let acted = false;
    for (const seat of [0, 1]) {
      const v = viewOf(s, content, seat, 'en');
      const m = v.match;
      if (v.phase === 'loadout' && !v.loadoutIn.you) {
        s = applyCommand(s, content, seat, { type: 'loadout', cards: [] }, now).state;
        acted = true;
      } else if (m.stage === 'play' && m.battleStep === 'category' && m.possession.attacker === 'player') {
        const open = m.categories.player.find((c) => !m.usedCategories.player.includes(c.id));
        if (open) {
          const r = applyCommand(s, content, seat, { type: 'category', round: m.round, categoryId: open.id }, now);
          if (!r.error) { s = r.state; acted = true; }
        }
      } else if (m.stage === 'play' && m.battleStep === 'cards' && m.choice.player === undefined) {
        const r = applyCommand(s, content, seat, { type: 'card', duel: m.duelNo, card: null }, now);
        if (!r.error) { s = r.state; acted = true; }
      } else if ((m.stage === 'play' || m.stage === 'shootout') && m.battleStep === 'mcq' && m.mcq && m.mcq.answers.player === null) {
        // The view hides the right answer: a seat that "knows" uses the pack (as a test oracle only).
        const q = content.mcqs.find((x) => x.id === s.match.mcq!.question.id)!;
        const index = answers(seat, true) ? q.correctIndex : (q.correctIndex + 1) % 4;
        const r = applyCommand(s, content, seat, { type: 'answer', key: m.mcq.key, index }, m.mcq.startedAt + 200 + seat * 100);
        if (!r.error) { s = r.state; acted = true; }
      } else if (m.numeric && !m.numeric.result && m.numeric.guesses.player.value === null) {
        const r = applyCommand(s, content, seat, { type: 'guess', key: m.numeric.key, value: 20 + seat }, now);
        if (!r.error) { s = r.state; acted = true; }
      }
    }
    if (!acted) {
      now = Math.max(now + 1, s.deadline);
      s = tick(s, content, now);
    }
  }
  return s;
}

describe('zone match room engine', () => {
  it('plays a match from the loadout pick to the end', () => {
    const end = play(startMatch(2, content, 0), (seat) => seat === 0);
    expect(end.phase).toBe('over');
    const st = standings(end);
    expect(st.find((x) => x.seat === 0)!.place).toBe(1);
    expect(st.find((x) => x.seat === 1)!.place).toBe(2);
  });

  it('never shows a seat the right answer or the other answer before the reveal', () => {
    let s = startMatch(2, content, 0);
    s = applyCommand(s, content, 0, { type: 'loadout', cards: [] }, 0).state;
    s = applyCommand(s, content, 1, { type: 'loadout', cards: [] }, 0).state;
    let now = 0;
    for (let i = 0; i < 200 && !(s.match.stage === 'play' && s.match.battleStep === 'mcq'); i += 1) {
      const v = viewOf(s, content, s.match.possession.attacker === 'player' ? 0 : 1, 'en');
      if (v.match.battleStep === 'category') {
        const open = v.match.categories.player.find((c) => !v.match.usedCategories.player.includes(c.id))!;
        const seat = s.match.possession.attacker === 'player' ? 0 : 1;
        s = applyCommand(s, content, seat, { type: 'category', round: s.match.round, categoryId: open.id }, now).state;
        continue;
      }
      now = Math.max(now + 1, s.deadline);
      s = tick(s, content, now);
    }
    expect(s.match.battleStep).toBe('mcq');
    s = applyCommand(s, content, 1, { type: 'answer', key: s.match.mcq!.key, index: 2 }, s.match.mcq!.startedAt + 100).state;
    for (const seat of [0, 1]) {
      const v = viewOf(s, content, seat, 'en');
      expect(v.match.mcq!.answers.opponent).toBeNull();
      expect(v.question!.prompt).toContain('Question');
      // The real id never leaves the server (the questions API answers by id).
      expect(JSON.stringify(v)).not.toContain(s.match.mcq!.question.id);
    }
    // No seat sees the right answer before the reveal; the locked seat gets only whether its own answer was right.
    for (const seat of [0, 1]) expect(viewOf(s, content, seat, 'en').match.mcq!.question.correctIndex).toBe(-1);
    expect(JSON.stringify(viewOf(s, content, 0, 'en'))).not.toContain('"correctIndex":' + s.match.mcq!.question.correctIndex + ',"categoryId"');
    expect(viewOf(s, content, 1, 'en').match.mcq!.mine).toBe(s.match.mcq!.question.correctIndex === 2 ? 'correct' : 'wrong');
    expect(viewOf(s, content, 0, 'en').match.mcq!.mine).toBeUndefined();
    expect(viewOf(s, content, 0, 'en').opponentAnswered).toBe(true);
    expect(viewOf(s, content, 1, 'en').match.mcq!.answers.player).toBe(2);
  });

  it('rejects a stale answer for an earlier question', () => {
    const s = play(startMatch(2, content, 0), () => true, 40);
    const r = applyCommand(s, content, 0, { type: 'answer', key: 999999, index: 0 }, 0);
    expect(r.error === 'stale' || r.error === 'not_open').toBe(true);
  });

  it('a seat that leaves loses', () => {
    let s = startMatch(2, content, 0);
    s = seatsChanged(s, [{ seat: 1, change: 'leave' }]);
    expect(s.phase).toBe('over');
    expect(standings(s).find((x) => x.seat === 0)!.place).toBe(1);
  });
});

describe('zone match room engine: review fixes', () => {
  /** Plays up to the first open question. */
  function toFirstQuestion(): { s: ZoneMatchState; now: number } {
    let s = startMatch(2, content, 0);
    s = applyCommand(s, content, 0, { type: 'loadout', cards: [] }, 0).state;
    s = applyCommand(s, content, 1, { type: 'loadout', cards: [] }, 0).state;
    let now = 0;
    for (let i = 0; i < 200 && !(s.match.stage === 'play' && s.match.battleStep === 'mcq'); i += 1) {
      if (s.match.battleStep === 'category' && s.match.stage === 'play') {
        const seat = s.match.possession.attacker === 'player' ? 0 : 1;
        const v = viewOf(s, content, seat, 'en');
        const open = v.match.categories.player.find((c) => !v.match.usedCategories.player.includes(c.id))!;
        s = applyCommand(s, content, seat, { type: 'category', round: s.match.round, categoryId: open.id }, now).state;
        continue;
      }
      now = Math.max(now + 1, s.deadline);
      s = tick(s, content, now);
    }
    return { s, now };
  }

  it('an outage restarts the open question without changing a time already locked in', () => {
    const { s: open, now } = toFirstQuestion();
    const answered = applyCommand(open, content, 0, { type: 'answer', key: open.match.mcq!.key, index: 0 }, open.match.mcq!.startedAt + 4000).state;
    const elapsed = answered.match.mcq!.answeredAt.player! - answered.match.mcq!.startedAt;
    const later = now + 60_000;
    const recovered = afterOutage(answered, later);
    expect(recovered.match.mcq!.startedAt).toBe(later);
    expect(recovered.match.mcq!.answeredAt.player! - recovered.match.mcq!.startedAt).toBe(elapsed);
    expect(recovered.match.mcq!.deadline - later).toBe(open.match.mcq!.deadline - open.match.mcq!.startedAt);
  });

  it('a live card for an earlier question (before a Substitution) is stale', () => {
    const { s } = toFirstQuestion();
    const r = applyCommand(s, content, 0, { type: 'live', duel: s.match.duelNo, key: s.match.mcq!.key + 1, card: 'fifty-fifty' }, s.match.mcq!.startedAt + 100);
    expect(r.error).toBe('stale');
  });

  it("keeps the other seat's blind card hidden after the state was stored as JSON", () => {
    let s = toFirstQuestion().s;
    // Next duel's card window, both sides through JSON as the runtime stores them.
    s = JSON.parse(JSON.stringify({ ...s, match: { ...s.match, battleStep: 'cards', choice: { player: 'fog', opponent: undefined } } }));
    // Seat 1 learns only that they have picked (null), never the card.
    const v = viewOf(s, content, 1, 'en');
    expect(v.match.choice.opponent).toBeNull();
    expect(JSON.stringify(v.match.choice)).not.toContain('fog');
    expect(viewOf(s, content, 0, 'en').match.choice.player).toBe('fog');
  });
});

describe('zone match room engine: Kick Off', () => {
  /** Ticks (picking each attack's first category) until a question is open. */
  function toQuestion(s0: ZoneMatchState, from = 0): { s: ZoneMatchState; now: number } {
    let s = s0;
    let now = from;
    for (let i = 0; i < 200 && !(s.match.battleStep === 'mcq' && s.match.mcq && s.match.stage === 'play'); i += 1) {
      const m = s.match;
      if (m.stage === 'play' && m.battleStep === 'category') {
        const seat = m.possession.attacker === 'player' ? 0 : 1;
        const v = viewOf(s, content, seat, 'en').match;
        const open = v.categories.player.find((c) => !v.usedCategories.player.includes(c.id))!;
        s = applyCommand(s, content, seat, { type: 'category', round: m.round, categoryId: open.id }, now).state;
        continue;
      }
      now = Math.max(now + 1, s.deadline);
      s = tick(s, content, now);
    }
    return { s, now };
  }

  it('starts straight into the match with empty hands for both seats', () => {
    const s = startMatch(2, content, 0);
    expect(s.phase).toBe('match');
    expect(s.match.deck.player).toEqual([]);
    expect(s.match.deck.opponent).toEqual([]);
    expect(s.match.stage).toBe('showdown');
    // No reveal of loadouts: the showdown goes straight to the categories.
    expect(tick(s, content, s.deadline).match.stage).toBe('categories');
  });

  it('resumes a stored match with retired cards without revealing or dealing them again', () => {
    const saved = startMatch(2, content, 0);
    saved.match.deck = JSON.parse('{"player":["ask-the-fans"],"opponent":["shuffle-press"]}');
    expect(viewOf(saved, content, 0, 'en').match.deck).toEqual({ player: [], opponent: [] });
    const { s } = toQuestion(saved);
    expect(s.match.mcq).toBeTruthy();
    expect(s.match.deck).toEqual({ player: [], opponent: [] });
  });

  it('rejects a stale client trying to play a helpline and accepts its answer', () => {
    const { s, now } = toQuestion(startMatch(2, content, 0));
    const m = s.match;
    const used = applyCommand(s, content, 0, { type: 'live', duel: m.duelNo, key: m.mcq!.key, card: 'fifty-fifty' }, now + 100);
    expect(used.error).toBeDefined();
    expect(applyCommand(s, content, 0, { type: 'answer', key: m.mcq!.key, index: 0 }, m.mcq!.startedAt + 200).error).toBeUndefined();
  });

  it('gives two seconds to read the question, then the whole seven to answer it', () => {
    const { s, now } = toQuestion(startMatch(2, content, 0));
    const { key, startedAt, deadline } = s.match.mcq!;
    expect([startedAt - now, deadline - startedAt]).toEqual([2_000, 7_000]);
    expect(applyCommand(s, content, 0, { type: 'answer', key, index: 0 }, startedAt - 1).error).toBe('rejected');
    expect(applyCommand(s, content, 0, { type: 'answer', key, index: 0 }, startedAt).error).toBeUndefined();
    expect(applyCommand(s, content, 0, { type: 'answer', key, index: 0 }, deadline).error).toBeUndefined();
    expect(afterOutage(s, startedAt - 500)).toBe(s);
  });

  it('counts an answer tapped in time that arrives a moment late, and shows the answers only after that moment', () => {
    const { s } = toQuestion(startMatch(2, content, 0));
    const { key, deadline, question } = s.match.mcq!;
    const right = question.correctIndex;
    expect(s.deadline).toBe(deadline + LATE_ANSWER_MS);
    expect(tick(s, content, deadline + LATE_ANSWER_MS - 1)).toBe(s);
    const late = applyCommand(s, content, 0, { type: 'answer', key, index: right }, deadline + LATE_ANSWER_MS - 1);
    expect(late.error).toBeUndefined();
    expect(late.state.match.mcq!.answers.player).toBe(right);
    expect(applyCommand(s, content, 0, { type: 'answer', key, index: right }, deadline + LATE_ANSWER_MS + 1).error).toBe('rejected');
    expect(tick(s, content, deadline + LATE_ANSWER_MS).match.battleStep).toBe('mcqReveal');
  });

  it('goes on with a question a server from before the late moment asked: it ends at its clock', () => {
    const { s } = toQuestion(startMatch(2, content, 0));
    const { deadline } = s.match.mcq!;
    const older = { ...s, deadline, match: { ...s.match, advanceAt: deadline } };
    expect(tick(older, content, deadline).match.battleStep).toBe('mcqReveal');
  });

  it('gives the late moment on a clock cut short by Time Wasting too, and no longer', () => {
    const { s } = toQuestion(startMatch(2, content, 0));
    const { key, deadline } = s.match.mcq!;
    const cut = { ...s, match: { ...s.match, mcq: { ...s.match.mcq!, squeeze: { player: 5_000, opponent: 0 } } } };
    const at = (ms: number) => applyCommand(cut, content, 0, { type: 'answer', key, index: 0 }, ms).error;
    expect(at(deadline - 5_000 + LATE_ANSWER_MS)).toBeUndefined();
    expect(at(deadline - 5_000 + LATE_ANSWER_MS + 1)).toBe('rejected');
  });

  it('scores a penalty answer that arrived late: it still beats a wrong one, with the least points', () => {
    let m = reducer(IDLE, { type: 'LAB_SHOOTOUT', categoryPool: startMatch(2, content, 0).match.categoryPool, opener: 'player', now: 0 });
    const pack = engineContent(content);
    m = reducer(m, { type: 'ADVANCE', content: pack, now: m.advanceAt! });
    m = reducer(m, { type: 'ANSWER', side: 'player', index: m.mcq!.question.correctIndex, now: m.mcq!.deadline + LATE_ANSWER_MS });
    while (m.shootout!.kicks.length === 0) m = reducer(m, { type: 'ADVANCE', content: pack, now: m.advanceAt! });
    expect(m.shootout!.kicks[0]).toMatchObject({ result: 'goal', points: { player: 10, opponent: 0 } });
  });
});
