import { describe, expect, it, vi } from 'vitest';
import {
  applyCommand, bestCategory, startMatch, tick, viewOf, zoneMatchPackSchema, type ZoneMatchContent, type ZoneMatchState,
} from '../../src/modules/room/games/zone-match/zone-match.engine.js';
import { zoneBotInternals } from '../../src/modules/room/games/zone-match/zone-match.bot.js';

// Invented content only (the repo is public).
const text = (t: string) => ({ en: t });
const categories = Array.from({ length: 12 }, (_, i) => ({ id: `cat${i}`, name: text(`Category ${i}`), imageUrl: null, icon: null }));
const mcqs = categories.flatMap((c) =>
  Array.from({ length: 10 }, (_, n) => ({ id: `${c.id}-q${n}`, categoryId: c.id, prompt: text(`Made-up ${n} of ${c.id}`), options: [text('a'), text('b'), text('c'), text('d')], correctIndex: n % 4 })));
const content: ZoneMatchContent = zoneMatchPackSchema.parse({
  seed: 99, categories, mcqs, fallback: mcqs.slice(0, 20).map((q) => q.id),
  numerics: Array.from({ length: 8 }, (_, i) => ({ id: `n${i}`, prompt: text(`Invented number ${i}?`), unit: text('units'), value: 10 + i * 7, step: 1, precision: 0 })),
  rules: { counters: false, downsides: false, attackerWinsTies: false, energy: false, hiddenLoadouts: false, bicycle: 'comeback' },
});

function toReveal(): { s: ZoneMatchState; now: number } {
  let s = startMatch(2, content, 0);
  while (s.match.battleStep !== 'mcq' || !s.match.mcq) s = tick(s, content, s.deadline);
  const { key, question, startedAt } = s.match.mcq;
  const right = content.mcqs.find((q) => q.id === question.id)!.correctIndex;
  s = applyCommand(s, content, 0, { type: 'answer', key, index: right }, startedAt + 900).state;
  expect(viewOf(s, content, 0, 'en').canSkip).toBeUndefined();
  s = applyCommand(s, content, 1, { type: 'answer', key, index: (right + 1) % 4 }, startedAt + 1_400).state;
  return { s, now: startedAt + 1_400 };
}

describe('moving on before the time is up', () => {
  it('needs both players; the first one shows as waiting on both screens', () => {
    const { s, now } = toReveal();
    expect(s.match.battleStep).toBe('mcqReveal');
    const { seq } = s.match;
    expect(viewOf(s, content, 0, 'en').canSkip).toBe(true);
    const one = applyCommand(s, content, 0, { type: 'skip', seq }, now + 300);
    expect(one.error).toBeUndefined();
    expect(one.state.match.battleStep).toBe('mcqReveal');
    expect(one.state.deadline).toBe(s.deadline);
    expect(viewOf(one.state, content, 1, 'en').match.skips).toEqual({ seq, by: { player: false, opponent: true } });
    // Tapping again changes nothing and is no mistake.
    const twice = applyCommand(one.state, content, 0, { type: 'skip', seq }, now + 400);
    expect(twice).toEqual({ state: one.state });
    const both = applyCommand(one.state, content, 1, { type: 'skip', seq }, now + 500).state;
    expect(both.match.battleStep).not.toBe('mcqReveal');
    expect(both.match.seq).not.toBe(seq);
  });

  it('a tap for a moment that has passed, or while a question is open, does nothing and is no mistake', () => {
    const { s, now } = toReveal();
    expect(applyCommand(s, content, 0, { type: 'skip', seq: s.match.seq - 1 }, now + 100)).toEqual({ state: s });
    let open = startMatch(2, content, 0);
    while (open.match.battleStep !== 'mcq' || !open.match.mcq) open = tick(open, content, open.deadline);
    const at = open.match.mcq!.startedAt + 100;
    const after = applyCommand(open, content, 1, { type: 'skip', seq: open.match.seq }, at);
    expect(after.error).toBeUndefined();
    expect(after.state.match.battleStep).toBe('mcq');
    expect(after.state.match.skips).toBeUndefined();
  });

  it('a computer seat goes along when it is asked, soon but not at once, and not every time', () => {
    const { s, now } = toReveal();
    const asked = applyCommand(s, content, 0, { type: 'skip', seq: s.match.seq }, now + 300).state;
    const view = viewOf(asked, content, 1, 'en');
    const driver = () => ({ botUserId: 'b', running: null, timer: null, lease: null, planned: new Map<string, number>(), startedAt: 0, play: null, mind: null, noticed: null });
    const waits = Array.from({ length: 400 }, () => {
      const d = driver();
      for (let t = now + 300; t < now + 1_300; t += 50) if (zoneBotInternals.decide(view, content, d, t)?.type === 'skip') return t - now - 300;
      return Infinity;
    });
    const went = waits.filter(Number.isFinite);
    expect(went.length).toBeGreaterThan(280);
    expect(went.length).toBeLessThan(385);
    expect(Math.min(...went)).toBeGreaterThanOrEqual(250);
  });
});

describe("a computer seat's hand, on the rival's screen", () => {
  it('types nothing for a number it will not send', () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      const view = { phase: 'match', match: { stage: 'play', battleStep: 'numeric', round: 0, categories: {}, usedCategories: {}, possession: {}, numeric: { key: 4 } } } as never;
      const typed = (at: number) => {
        const said: unknown[] = [];
        const d = { botUserId: 'b', running: null, timer: null, lease: null, planned: new Map([['num-4', at]]), startedAt: 0, play: null, mind: null, noticed: null };
        zoneBotInternals.fidget(view, d, now, (signal) => { said.push(signal); });
        vi.advanceTimersByTime(10_000);
        return said;
      };
      expect(typed(Infinity)).toEqual([]);
      expect(typed(now + 5_000)).toEqual([{ kind: 'typing', key: 4 }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends on the category it then picks', () => {
    vi.useFakeTimers();
    try {
      let s = startMatch(2, content, 0);
      while (s.match.battleStep !== 'category') s = tick(s, content, s.deadline);
      const seat = s.match.possession.attacker === 'player' ? 0 : 1;
      const view = viewOf(s, content, seat, 'en');
      for (let i = 0; i < 50; i += 1) {
        const d = { botUserId: 'b', running: null, timer: null, lease: null, planned: new Map<string, number>(), startedAt: 0, play: null, mind: null, noticed: null };
        const said: unknown[] = [];
        const now = Date.now();
        expect(zoneBotInternals.decide(view, content, d, now)).toBeNull();
        zoneBotInternals.fidget(view, d, now, (signal) => { said.push(signal); });
        zoneBotInternals.fidget(view, d, now, (signal) => { said.push(signal); });
        vi.advanceTimersByTime(6_000);
        const pick = zoneBotInternals.decide(view, content, d, now + 6_000);
        expect(said.length).toBeLessThanOrEqual(2);
        expect(said.at(-1)).toEqual({ kind: 'touch', key: view.match.round, categoryId: (pick as { categoryId: string }).categoryId });
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the best category at full time', () => {
  it('most right answers, then the fewest wrong; none without a right answer', () => {
    let s = startMatch(2, content, 0);
    while (s.phase === 'match') {
      const q = s.match.battleStep === 'mcq' ? s.match.mcq : null;
      if (q && q.answers.player === null && s.match.stage === 'play') {
        const right = content.mcqs.find((m) => m.id === q.question.id)!.correctIndex;
        s = applyCommand(s, content, 0, { type: 'answer', key: q.key, index: right }, q.startedAt + 500).state;
      }
      s = tick(s, content, s.deadline);
    }
    const best = viewOf(s, content, 0, 'en').best!;
    expect(best.you).toEqual(bestCategory(s, 0));
    expect(best.you!.correct).toBeGreaterThan(0);
    expect(best.them).toBeNull();
    expect(viewOf(s, content, 1, 'en').best).toEqual({ you: null, them: best.you });
  });
});
