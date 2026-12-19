import { describe, expect, it } from 'vitest';
import {
  afterOutage, applyCommand, consumeOf, startMatch, tick, unspentItems, viewOf, zoneMatchPackSchema,
  type ZoneMatchCommand, type ZoneMatchContent, type ZoneMatchState,
} from '../../src/modules/room/games/zone-match/zone-match.engine.js';
import {
  zoneMatchFreeV1Engine, zoneMatchItemsEngine, zoneMatchPaidV2Engine, zoneMatchPickDraftV4Engine, zoneMatchPickItemsV5Engine, zoneMatchRoomEngine,
} from '../../src/modules/room/games/zone-match/zone-match.room.js';
import { currentRoomEngine, roomEngineFor } from '../../src/modules/room/room.registry.js';
import { FREEZE_MS, HELPLINES, NOISE_MS, type CardId } from '../../src/modules/room/games/zone-match/engine/zoneMatch.cards.js';
import { MCQ_MS, cardPhase, fansPoll, IDLE } from '../../src/modules/room/games/zone-match/engine/zoneMatch.machine.js';
import { botLoadout, cleanPicks } from '../../src/modules/room/games/zone-match/zone-match.loadouts.js';

// Invented content only (the repo is public): made-up categories, questions and numbers.
const text = (t: string) => ({ en: t, es: t });
const categories = Array.from({ length: 12 }, (_, i) => ({ id: `cat${i}`, name: text(`Category ${i}`), imageUrl: null, icon: null }));
const mcqs = categories.flatMap((c) =>
  Array.from({ length: 10 }, (_, n) => ({ id: `${c.id}-q${n}`, categoryId: c.id, prompt: text(`Question ${n} of ${c.id}`), options: [text(`a${n}`), text(`b${n}`), text(`c${n}`), text(`d${n}`)], correctIndex: n % 4 })),
);
const base = {
  seed: 4242,
  categories,
  mcqs,
  fallback: mcqs.slice(0, 20).map((q) => q.id),
  numerics: Array.from({ length: 8 }, (_, i) => ({ id: `n${i}`, prompt: text(`Invented number ${i}?`), unit: text('units'), value: 10 + i * 7, step: 1, precision: 0 })),
  rules: { counters: false, downsides: false, attackerWinsTies: false, energy: false, hiddenLoadouts: false, bicycle: 'comeback' },
};
const items = (a: string[], b: string[]): ZoneMatchContent => zoneMatchPackSchema.parse({
  ...base, loadouts: [{ helplines: a, celebration: 'samba', tifo: 'inferno' }, { helplines: b, celebration: 'classic', tifo: 'matchday-mix' }],
});
const legacy: ZoneMatchContent = zoneMatchPackSchema.parse(base);

/** The match clock run until the first question is open (no one picks a category: the clock does). */
function toQuestion(content: ZoneMatchContent, s0 = startMatch(2, content, 0), from = 0): { s: ZoneMatchState; now: number } {
  let s = s0;
  let now = from;
  for (let i = 0; i < 200; i += 1) {
    if (s.match.stage === 'play' && s.match.battleStep === 'mcq') return { s, now };
    now = Math.max(now + 1, s.deadline);
    s = tick(s, content, now);
  }
  throw new Error('no question');
}
const live = (s: ZoneMatchState, card: CardId): ZoneMatchCommand =>
  ({ type: 'live', duel: s.match.duelNo, key: s.match.mcq!.key, card });
const pack = (content: ZoneMatchContent, s: ZoneMatchState) => content.mcqs.find((q) => q.id === s.match.mcq!.question.id)!;

describe('engine versions are pinned', () => {
  it('v1 free, v2/v4/v6 coin-priced, v5/v7 inventory-backed (no coins)', () => {
    expect(roomEngineFor('zone_match', 1)).toBe(zoneMatchFreeV1Engine);
    expect(roomEngineFor('zone_match', 2)).toBe(zoneMatchPaidV2Engine);
    expect(roomEngineFor('zone_match', 4)).toBe(zoneMatchPickDraftV4Engine);
    expect(roomEngineFor('zone_match', 5)).toBe(zoneMatchPickItemsV5Engine);
    expect(roomEngineFor('zone_match', 6)).toBe(zoneMatchRoomEngine);
    expect(roomEngineFor('zone_match', 7)).toBe(zoneMatchItemsEngine);
    expect([zoneMatchFreeV1Engine.charge, zoneMatchFreeV1Engine.consume]).toEqual([undefined, undefined]);
    for (const e of [zoneMatchPaidV2Engine, zoneMatchPickDraftV4Engine, zoneMatchRoomEngine]) {
      expect(e.charge).toBeTypeOf('function');
      expect(e.consume).toBeUndefined();
    }
    for (const e of [zoneMatchPickItemsV5Engine, zoneMatchItemsEngine]) {
      expect(e.charge).toBeUndefined();
      expect(e.consume).toBeTypeOf('function');
      expect(e.unspent).toBeTypeOf('function');
    }
    // A match keeps the version it began with: the engines of the old versions report those versions.
    expect([zoneMatchPickDraftV4Engine.version, zoneMatchPickItemsV5Engine.version, zoneMatchRoomEngine.version, zoneMatchItemsEngine.version]).toEqual([4, 5, 6, 7]);
  });

  it('the pack decides the version: loadouts 7, a draft 6, else 2', () => {
    const dealer = currentRoomEngine('zone_match');
    expect(dealer.versionForContent!(items([], []))).toBe(7);
    expect(dealer.versionForContent!(legacy)).toBe(2);
  });

  it('a coin-priced pack still deals every seat the three paid helplines; an items match never charges coins for them', () => {
    const s = zoneMatchRoomEngine.start(2, legacy, 0);
    expect(s.match.deck.player).toEqual([...HELPLINES]);
    expect(s.match.items).toBeUndefined();
    const { s: q, now } = toQuestion(items(['fifty'], []));
    const after = applyCommand(q, items(['fifty'], []), 0, live(q, 'fifty-fifty'), now + 100).state;
    expect(zoneMatchItemsEngine.charge).toBeUndefined();
    expect(consumeOf(q, after, 0, live(q, 'fifty-fifty'))).toEqual({ itemId: 'fifty' });
  });

  it('Second Ball stays a blind playstyle outside v5', () => {
    expect(cardPhase(IDLE, 'second-ball')).toBe('blind');
    expect(cardPhase({ items: true }, 'second-ball')).toBe('live');
  });
});

describe('v5 decks are exactly the picks', () => {
  it('each seat its own picks, none stays none (no random fill, no budget filter)', () => {
    const s = startMatch(2, items(['fans', 'shuffle', 'noise'], []), 0);
    expect(s.match.items).toBe(true);
    expect(s.match.deck.player).toEqual(['ask-the-fans', 'shuffle-press', 'crowd-noise']);
    expect(s.match.deck.opponent).toEqual([]);
  });

  it('a card outside the seat’s picks is refused, nothing consumed', () => {
    const content = items(['fans'], []);
    const { s, now } = toQuestion(content);
    const r = applyCommand(s, content, 1, live(s, 'ask-the-fans'), now + 100);
    expect(r.error).toBe('rejected');
    expect(consumeOf(s, r.state, 1, live(s, 'ask-the-fans'))).toBeNull();
  });

  it('the opponent’s picks show from the coin toss on; cosmetics from the start', () => {
    const content = items(['fans', 'freeze'], ['fog']);
    const s = startMatch(2, content, 0);
    const early = viewOf(s, content, 1, 'en');
    expect(early.match.deck.opponent).toEqual([]);
    expect(early.loadouts).toEqual({ you: { helplines: ['fog'], celebration: 'classic', tifo: 'matchday-mix' }, them: { helplines: [], celebration: 'samba', tifo: 'inferno' } });
    const { s: q } = toQuestion(content);
    const later = viewOf(q, content, 1, 'en');
    expect(later.match.deck.opponent).toEqual(['ask-the-fans', 'freeze-frame']);
    expect(later.loadouts?.them.helplines).toEqual(['fans', 'freeze']);
  });
});

describe('Ask the Fans', () => {
  it('only the asker sees the poll — before the reveal and after it', () => {
    const content = items(['fans'], []);
    const { s, now } = toQuestion(content);
    const after = applyCommand(s, content, 0, live(s, 'ask-the-fans'), now + 100).state;
    const poll = viewOf(after, content, 0, 'en').match.mcq!.fans!.player!;
    expect(poll).toHaveLength(4);
    expect(poll.reduce((a, b) => a + b, 0)).toBe(100);
    const theirs = viewOf(after, content, 1, 'en');
    expect(theirs.match.mcq!.fans).toEqual({ player: null, opponent: null });
    expect(JSON.stringify(theirs)).not.toContain(JSON.stringify(poll));
    // After the reveal (both answered, the clock moved on) the other seat still never gets it.
    let r = applyCommand(after, content, 0, { type: 'answer', key: after.match.mcq!.key, index: 0 }, now + 200).state;
    r = applyCommand(r, content, 1, { type: 'answer', key: r.match.mcq!.key, index: 1 }, now + 300).state;
    r = tick(r, content, r.deadline);
    expect(r.match.battleStep).toBe('mcqReveal');
    expect(viewOf(r, content, 1, 'en').match.mcq!.fans).toEqual({ player: null, opponent: null });
    expect(viewOf(r, content, 0, 'en').match.mcq!.fans!.player).toEqual(poll);
  });

  it('puts the right answer on top about seven times in ten, never certain', () => {
    let seed = 7;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    let top = 0;
    const N = 4000;
    for (let i = 0; i < N; i += 1) {
      const correct = i % 4;
      const poll = fansPoll(correct, 4, random);
      expect(poll.reduce((a, b) => a + b, 0)).toBe(100);
      expect(Math.max(...poll)).toBeLessThan(100);
      expect(Math.min(...poll)).toBeGreaterThan(0);
      if (poll[correct] === Math.max(...poll) && poll.filter((p) => p === poll[correct]).length === 1) top += 1;
    }
    expect(top / N).toBeGreaterThan(0.6);
    expect(top / N).toBeLessThan(0.85);
  });
});

describe('Ask the Fans looks the same whether it is right or wrong', () => {
  it('a decisive poll is still sometimes wrong, and the leader’s share doesn’t depend on being right', () => {
    let seed = 11;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const leads = { right: [] as number[], wrong: [] as number[] };
    for (let i = 0; i < 6000; i += 1) {
      const poll = fansPoll(0, 4, random);
      const top = Math.max(...poll);
      if (poll.filter((p) => p === top).length > 1) continue;
      (poll[0] === top ? leads.right : leads.wrong).push(top);
    }
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    expect(Math.abs(mean(leads.right) - mean(leads.wrong))).toBeLessThan(1.5);
    expect(Math.max(...leads.wrong)).toBeGreaterThanOrEqual(Math.max(...leads.right) - 3);
  });
});

describe('Swap Question doesn’t hand items out twice', () => {
  it('a Second Ball retry spent on the swapped-out question is not given again', () => {
    const content = items(['second'], ['swap']);
    const { s, now } = toQuestion(content);
    const key = s.match.mcq!.key;
    let r = applyCommand(s, content, 0, live(s, 'second-ball'), now + 100).state;
    const q = pack(content, r);
    r = applyCommand(r, content, 0, { type: 'answer', key, index: (q.correctIndex + 1) % 4 }, now + 200).state;
    expect(r.match.mcq!.firstMiss.player).not.toBeNull();
    r = applyCommand(r, content, 1, live(r, 'substitution'), now + 300).state;
    expect(r.match.mcq!.question.id).not.toBe(q.id);
    const q2 = pack(content, r);
    const wrong = applyCommand(r, content, 0, { type: 'answer', key: r.match.mcq!.key, index: (q2.correctIndex + 1) % 4 }, now + 400).state;
    expect(wrong.match.mcq!.answers.player).toBe((q2.correctIndex + 1) % 4);
    expect(wrong.match.mcq!.firstMiss.player).toBeNull();
  });
});

describe('Freeze Frame', () => {
  it('+5 s for the user only: the deadline and the step clock move, the other side’s window does not', () => {
    const content = items(['freeze'], []);
    const { s, now } = toQuestion(content);
    const deadline = s.match.mcq!.deadline;
    const after = applyCommand(s, content, 0, live(s, 'freeze-frame'), now + 100).state;
    expect(after.match.mcq!.deadline).toBe(deadline + FREEZE_MS);
    expect(after.match.advanceAt).toBe(deadline + FREEZE_MS);
    expect(after.deadline).toBe(deadline + FREEZE_MS);
    const mine = viewOf(after, content, 0, 'en').match.mcq!;
    const theirs = viewOf(after, content, 1, 'en').match.mcq!;
    expect(mine.deadline - (mine.squeeze?.player ?? 0)).toBe(deadline + FREEZE_MS);
    expect(theirs.deadline - (theirs.squeeze?.player ?? 0)).toBe(deadline);
    // The other side can't answer past its own window; the user can.
    const late = deadline + 1000;
    expect(applyCommand(after, content, 1, { type: 'answer', key: after.match.mcq!.key, index: 0 }, late).error).toBe('rejected');
    expect(applyCommand(after, content, 0, { type: 'answer', key: after.match.mcq!.key, index: 0 }, late).error).toBeUndefined();
  });

  it('keeps the extra time through an outage: a fresh window of 12 s + 5 s, the other side 12 s', () => {
    const content = items(['freeze'], []);
    const { s, now } = toQuestion(content);
    const frozen = applyCommand(s, content, 0, live(s, 'freeze-frame'), now + 100).state;
    const back = frozen.match.mcq!.deadline + 60_000;
    const resumed = afterOutage(frozen, back);
    const mcq = resumed.match.mcq!;
    expect(mcq.deadline - back).toBe(MCQ_MS + FREEZE_MS);
    expect(mcq.deadline - mcq.squeeze!.opponent - back).toBe(MCQ_MS);
    expect(resumed.match.advanceAt).toBe(mcq.deadline);
  });

  it('an outage ends a Crowd Noise (it never comes back longer)', () => {
    const content = items(['noise'], []);
    const { s, now } = toQuestion(content);
    const noisy = applyCommand(s, content, 0, live(s, 'crowd-noise'), now + 100).state;
    const resumed = afterOutage(noisy, noisy.match.mcq!.deadline + 60_000);
    expect(resumed.match.mcq!.noiseUntil).toEqual({ player: null, opponent: null });
  });
});

describe('Second Ball as a live helpline', () => {
  it('arms one retry on this question', () => {
    const content = items(['second'], []);
    const { s, now } = toQuestion(content);
    const armed = applyCommand(s, content, 0, live(s, 'second-ball'), now + 100);
    expect(armed.error).toBeUndefined();
    const q = pack(content, s);
    const wrong = (q.correctIndex + 1) % 4;
    const missed = applyCommand(armed.state, content, 0, { type: 'answer', key: s.match.mcq!.key, index: wrong }, now + 200).state;
    expect(missed.match.mcq!.firstMiss.player).toBe(wrong);
    expect(missed.match.mcq!.answers.player).toBeNull();
    const retry = applyCommand(missed, content, 0, { type: 'answer', key: s.match.mcq!.key, index: q.correctIndex }, now + 300).state;
    expect(retry.match.mcq!.answers.player).toBe(q.correctIndex);
  });
});

describe('Crowd Noise', () => {
  it('shakes the other side’s answers for 3 s (both views see when), refused once they locked', () => {
    const content = items(['noise'], []);
    const { s, now } = toQuestion(content);
    const after = applyCommand(s, content, 0, live(s, 'crowd-noise'), now + 100).state;
    expect(after.match.mcq!.noiseUntil).toEqual({ player: null, opponent: now + 100 + NOISE_MS });
    expect(viewOf(after, content, 1, 'en').match.mcq!.noiseUntil!.player).toBe(now + 100 + NOISE_MS);
    const locked = applyCommand(s, content, 1, { type: 'answer', key: s.match.mcq!.key, index: 0 }, now + 50).state;
    expect(applyCommand(locked, content, 0, live(locked, 'crowd-noise'), now + 100).error).toBe('rejected');
  });
});

describe('Shuffle Press', () => {
  const content = items(['shuffle'], []);
  function shuffled() {
    const { s, now } = toQuestion(content);
    const played = applyCommand(s, content, 0, live(s, 'shuffle-press'), now + 100).state;
    expect(played.match.shuffleNext).toEqual({ player: false, opponent: true });
    // The current question is untouched: the next one of theirs is shuffled from its first paint.
    expect(played.match.mcq!.order).toBeUndefined();
    let r = applyCommand(played, content, 0, { type: 'answer', key: s.match.mcq!.key, index: 0 }, now + 200).state;
    r = applyCommand(r, content, 1, { type: 'answer', key: s.match.mcq!.key, index: 0 }, now + 300).state;
    let t = now + 300;
    for (let i = 0; i < 100 && (r.match.battleStep !== 'mcq' || r.match.mcq?.key === s.match.mcq!.key); i += 1) {
      t = Math.max(t + 1, r.deadline);
      r = tick(r, content, t);
    }
    return { s: r, now: t };
  }

  it('lands on the next question as one fixed order; taps, reveal and 50/50-style indexes map through it', () => {
    const { s, now } = shuffled();
    const order = s.match.mcq!.order!.opponent!;
    expect(order).toHaveLength(4);
    expect(order).not.toEqual([0, 1, 2, 3]);
    expect(s.match.mcq!.order!.player).toBeNull();
    expect(s.match.shuffleNext).toEqual({ player: false, opponent: false });
    const q = pack(content, s);
    const hers = viewOf(s, content, 1, 'en');
    const his = viewOf(s, content, 0, 'en');
    expect(his.question!.options).toEqual(q.options.map((o) => o.en));
    expect(hers.question!.options).toEqual(order.map((i) => q.options[i].en));
    expect(his.match.mcq!.order).toEqual({ player: null, opponent: null });
    expect(hers.match.mcq!.question.correctIndex).toBe(-1);
    // Seat 1 taps the right answer where it sees it: it is right.
    const at = order.indexOf(q.correctIndex);
    let r = applyCommand(s, content, 1, { type: 'answer', key: s.match.mcq!.key, index: at }, now + 100).state;
    expect(r.match.mcq!.answers.opponent).toBe(q.correctIndex);
    expect(viewOf(r, content, 1, 'en').match.mcq!.mine).toBe('correct');
    expect(viewOf(r, content, 1, 'en').match.mcq!.answers.player).toBe(at);
    r = applyCommand(r, content, 0, { type: 'answer', key: s.match.mcq!.key, index: q.correctIndex }, now + 200).state;
    r = tick(r, content, r.deadline);
    expect(r.match.battleStep).toBe('mcqReveal');
    // At the reveal each seat sees the right answer and both answers at its own places.
    const v1 = viewOf(r, content, 1, 'en').match.mcq!;
    expect(v1.question.correctIndex).toBe(at);
    expect(v1.answers).toEqual({ player: at, opponent: at });
    const v0 = viewOf(r, content, 0, 'en').match.mcq!;
    expect(v0.question.correctIndex).toBe(q.correctIndex);
  });

  it('survives a resync: the same order on every view', () => {
    const { s } = shuffled();
    expect(viewOf(structuredClone(s), content, 1, 'en').question).toEqual(viewOf(s, content, 1, 'en').question);
  });

  it('a Shuffle Press with no next question for its target is given back', () => {
    const { s, now } = toQuestion(content);
    const played = applyCommand(s, content, 0, live(s, 'shuffle-press'), now + 100).state;
    expect(unspentItems({ ...played, phase: 'over' })).toEqual([{ seat: 0, itemId: 'shuffle' }]);
    const { s: next } = shuffled();
    expect(unspentItems({ ...next, phase: 'over' })).toEqual([]);
    expect(unspentItems(toQuestion(legacy).s)).toEqual([]);
  });
});

describe('loadouts', () => {
  it('cleans picks: known, distinct, at most three', () => {
    expect(cleanPicks(['fans', 'fans', 'bogus', 'fog', 'swap', 'noise'])).toEqual(['fans', 'fog', 'swap']);
    expect(cleanPicks(undefined)).toEqual([]);
  });

  it('bots bring believable loadouts: 0–3 distinct helplines, owned-looking cosmetics', () => {
    const counts = new Set<number>();
    for (let i = 0; i < 300; i += 1) {
      const l = botLoadout();
      counts.add(l.helplines.length);
      expect(new Set(l.helplines).size).toBe(l.helplines.length);
      expect(zoneMatchPackSchema.safeParse({ ...base, loadouts: [l, l] }).success).toBe(true);
    }
    expect([...counts].sort()).toEqual([0, 1, 2, 3]);
  });

  it('the pack refuses a malformed loadout', () => {
    expect(zoneMatchPackSchema.safeParse({ ...base, loadouts: [{ helplines: ['fans', 'fans'], celebration: 'x', tifo: 'y' }, { helplines: [], celebration: 'x', tifo: 'y' }] }).success).toBe(false);
    expect(zoneMatchPackSchema.safeParse({ ...base, loadouts: [{ helplines: ['a', 'b', 'c', 'd'], celebration: 'x', tifo: 'y' }, { helplines: [], celebration: 'x', tifo: 'y' }] }).success).toBe(false);
    expect(zoneMatchPackSchema.safeParse({ ...base, loadouts: [{ helplines: [], celebration: '<b>', tifo: 'y' }, { helplines: [], celebration: 'x', tifo: 'y' }] }).success).toBe(false);
  });
});
