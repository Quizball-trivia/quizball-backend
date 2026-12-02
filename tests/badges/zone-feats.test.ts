import { describe, expect, it } from 'vitest';
import {
  applyCommand, badgeFacts, categoryTally, seatsChanged, startMatch, tick, viewOf, zoneMatchPackSchema, type ZoneMatchContent, type ZoneMatchState,
} from '../../src/modules/room/games/zone-match/zone-match.engine.js';

// Invented content only (the repo is public): made-up categories, questions and numbers.
const text = (t: string) => ({ en: t });
const categories = Array.from({ length: 12 }, (_, i) => ({ id: `cat${i}`, name: text(`Category ${i}`), imageUrl: null, icon: null }));
const mcqs = categories.flatMap((c) =>
  Array.from({ length: 10 }, (_, n) => ({ id: `${c.id}-q${n}`, categoryId: c.id, prompt: text(`Question ${n} of ${c.id}`), options: [text('a'), text('b'), text('c'), text('d')], correctIndex: n % 4 })),
);
const content: ZoneMatchContent = zoneMatchPackSchema.parse({
  seed: 4242,
  categories,
  mcqs,
  fallback: mcqs.slice(0, 20).map((q) => q.id),
  numerics: Array.from({ length: 8 }, (_, i) => ({ id: `n${i}`, prompt: text(`Invented number ${i}?`), unit: text('units'), value: 10 + i * 7, step: 1, precision: 0 })),
  rules: { counters: false, downsides: false, attackerWinsTies: false, energy: false, hiddenLoadouts: false, bicycle: 'comeback' },
});

type Answer = (seat: number, n: number) => boolean | null;

/** Both seats play from their own views. `answer(seat, n)`: right, wrong or no answer on the seat's n-th question. */
function play(answer: Answer, opts: { helplineSeat?: number } = {}, limit = 4000): ZoneMatchState {
  let s = startMatch(2, content, 0);
  let now = 0;
  const asked = [0, 0];
  let helplineUsed = false;
  const decided = new Set<string>();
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
      } else if (opts.helplineSeat === seat && !helplineUsed && m.stage === 'play' && m.battleStep === 'mcq' && m.mcq && m.mcq.answers.player === null) {
        r = applyCommand(s, content, seat, { type: 'live', duel: m.duelNo, key: m.mcq.key, card: 'fifty-fifty' }, now + 50);
        if (!r.error) helplineUsed = true;
        else r = null;
      } else if ((m.stage === 'play' || m.stage === 'shootout') && m.battleStep === 'mcq' && m.mcq && m.mcq.answers.player === null && !decided.has(`${seat}:${s.match.mcq!.question.id}:${m.mcq.key}`)) {
        decided.add(`${seat}:${s.match.mcq!.question.id}:${m.mcq.key}`);
        const right = answer(seat, asked[seat]!);
        asked[seat]! += 1;
        if (right !== null) {
          const q = content.mcqs.find((x) => x.id === s.match.mcq!.question.id)!;
          r = applyCommand(s, content, seat, { type: 'answer', key: m.mcq.key, index: right ? q.correctIndex : (q.correctIndex + 1) % 4 }, now + 200 + seat * 100);
        }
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

describe('zone match badge facts', () => {
  it('a seat right first time on every window, with no helpline, has a Perfect Match; the other does not', () => {
    const end = play((seat) => seat === 0);
    expect(end.phase).toBe('over');
    expect(end.end?.reason).toBe('score');
    const facts = badgeFacts(end)!;
    expect(facts).not.toBeNull();
    expect(end.feats!.steps).toBe(end.steps);
    expect(end.feats!.windows).toBeGreaterThanOrEqual(3);
    expect(facts[0]!.perfect).toBe(true);
    expect(facts[1]!.perfect).toBe(false);
  });

  it('Specialist counts every question faced (unanswered = faced, not right), per category, like the tally counts answers', () => {
    const end = play((seat) => (seat === 0 ? true : null));
    const facts = badgeFacts(end)!;
    const faced = facts[0]!.specialist.reduce((n, s) => n + s.faced, 0);
    expect(faced).toBe(end.feats!.windows);
    expect(facts[1]!.specialist.reduce((n, s) => n + s.faced, 0)).toBe(faced);
    expect(facts[1]!.specialist.every((s) => s.correct === 0)).toBe(true);
    const answered1 = categoryTally(end).filter((t) => t.seat === 1).reduce((n, t) => n + t.answered, 0);
    expect(answered1).toBe(0);
    expect(facts[0]!.specialist.every((s) => s.correct === s.faced)).toBe(true);
  });

  it('one unanswered window spoils Perfect Match', () => {
    const end = play((seat, n) => (seat === 0 ? (n === 1 ? null : true) : false));
    expect(badgeFacts(end)![0]!.perfect).toBe(false);
  });

  it('one wrong first answer spoils Perfect Match', () => {
    const end = play((seat, n) => (seat === 0 ? n !== 2 : false));
    expect(badgeFacts(end)![0]!.perfect).toBe(false);
  });

  it('an own helpline spoils Perfect Match; the opponent’s does not', () => {
    const own = play((seat) => seat === 0, { helplineSeat: 0 });
    expect(own.feats!.helplines[0]).toBe(1);
    expect(badgeFacts(own)![0]!.perfect).toBe(false);
    const theirs = play((seat) => seat === 0, { helplineSeat: 1 });
    expect(theirs.feats!.helplines).toEqual([0, 1]);
    expect(badgeFacts(theirs)![0]!.perfect).toBe(true);
  });

  it('a match stepped without the accounting (an older replica) earns nothing', () => {
    const end = play((seat) => seat === 0);
    expect(badgeFacts({ ...end, steps: end.steps + 1 })).toBeNull();
    expect(badgeFacts({ ...end, feats: undefined })).toBeNull();
  });

  it('a walk-out or idle win earns nothing', () => {
    const start = play((seat) => seat === 0, {}, 8);
    expect(start.phase).toBe("match");
    const left = seatsChanged(start, [{ seat: 1, change: 'leave' }]);
    expect(left.end?.reason).toBe('left');
    expect(badgeFacts(left)).toBeNull();
    expect(badgeFacts({ ...left, end: { reason: 'idle', loser: 1 } })).toBeNull();
  });

  it('Comeback: the winner trailed by 2+ in regulation with no own helpline; a loser or a 1-goal deficit never', () => {
    const end = play((seat) => seat === 0);
    const winner = end.match.score.player > end.match.score.opponent || end.match.shootout?.winner === 'player' ? 0 : 1;
    const loser = 1 - winner;
    const withDeficit = (d: [number, number], h: [number, number] = [0, 0]): ZoneMatchState => ({ ...end, feats: { ...end.feats!, deficit: d, helplines: h } });
    const two: [number, number] = [0, 0];
    two[winner] = 2;
    expect(badgeFacts(withDeficit(two))![winner]!.comeback).toBe(true);
    const one: [number, number] = [0, 0];
    one[winner] = 1;
    expect(badgeFacts(withDeficit(one))![winner]!.comeback).toBe(false);
    const help: [number, number] = [0, 0];
    help[winner] = 1;
    expect(badgeFacts(withDeficit(two, help))![winner]!.comeback).toBe(false);
    const lost: [number, number] = [0, 0];
    lost[loser] = 3;
    expect(badgeFacts(withDeficit(lost))![loser]!.comeback).toBe(false);
  });

  it('the deficit is tracked from the regulation score only', () => {
    const end = play((seat) => seat === 0);
    // Seat 1 never answers right: seat 0 never trails, seat 1's deficit is the final margin or more.
    expect(end.feats!.deficit[0]).toBe(0);
    expect(end.feats!.deficit[1]).toBeGreaterThanOrEqual(end.match.score.player - end.match.score.opponent);
  });
});
