import { describe, expect, it } from 'vitest';
import '../setup.js';

const K = await import('../../src/modules/room/games/zone-match/zone-match.knowledge.js');
const { zoneBotPlay, zoneBotInternals, botCategoryStats } = await import('../../src/modules/room/games/zone-match/zone-match.bot.js');
const { MCQ_MS, NUMERIC_MS } = await import('../../src/modules/room/games/zone-match/engine/zoneMatch.machine.js');
const { blendCrowd, ESTIMATE_WEIGHT, reallyRight } = await import('../../src/modules/room/room.item-crowd.js');
const { itemAnswers, startMatch, tick, viewOf, applyCommand, zoneMatchPackSchema } = await import('../../src/modules/room/games/zone-match/zone-match.engine.js');

/** Invented: the right option first, a tempting wrong one second. */
const EVERYONE = [0.94, 0.03, 0.02, 0.01];
const NOBODY = [0.22, 0.5, 0.18, 0.1];
const rightShare = (shares: number[], skill: number) => {
  const knows = K.knowsChance(shares, 0, zoneBotPlay(skill).ability);
  let lucky = 0;
  for (let i = 0; i < 4000; i += 1) if (K.guessOption(shares, 0, [0, 1, 2, 3]) === 0) lucky += 1;
  return knows + (1 - knows) * (lucky / 4000);
};

describe('what a computer player knows', () => {
  it('everyone gets the easy one, only strong players the hard one', () => {
    expect(rightShare(EVERYONE, 0.3)).toBeGreaterThan(0.85);
    expect(rightShare(EVERYONE, 0.5)).toBeGreaterThan(0.9);
    expect(rightShare(NOBODY, 0.3)).toBeLessThan(0.3);
    expect(rightShare(NOBODY, 0.5)).toBeLessThan(0.35);
    expect(rightShare(NOBODY, 0.97)).toBeGreaterThan(0.35);
  });

  it('at every strength the easier question is the likelier one', () => {
    for (let s = 0; s <= 1; s += 0.05) {
      const chance = [0.95, 0.8, 0.6, 0.4, 0.25].map((r) => K.knowsChance([r, 0, 0, 0], 0, K.abilityAt(s)));
      expect([...chance].sort((a, b) => b - a)).toEqual(chance);
    }
    const ladder = [0, 0.3, 0.5, 0.7, 0.83, 0.915, 0.97, 1].map(K.abilityAt);
    expect([...ladder].sort((a, b) => a - b)).toEqual(ladder);
    expect(K.abilityAt(0.5)).toBe(0);
  });

  it('an ordinary player answers as the crowd does, wrong where the crowd goes wrong', () => {
    const n = 20_000;
    const seen = [0, 0, 0, 0];
    for (let i = 0; i < n; i += 1) seen[Math.random() < K.knowsChance(NOBODY, 0, 0) ? 0 : K.guessOption(NOBODY, 0, [0, 1, 2, 3])] += 1;
    seen.forEach((count, i) => expect(Math.abs(count / n - NOBODY[i])).toBeLessThan(0.04));
    expect(seen[1]).toBeGreaterThan(seen[2] * 2);
    expect([2, 3]).toContain(K.guessOption(NOBODY, 0, [2, 3]));
  });

  it('answers what it knows sooner, and easy ones soonest; never instantly', () => {
    const median = (right: number, knows: boolean) => Array.from({ length: 1001 }, () => K.answerTimeMs(right, knows, 1)).sort((a, b) => a - b)[500];
    expect(median(0.95, true)).toBeLessThan(median(0.35, true));
    expect(median(0.35, true)).toBeLessThan(median(0.35, false));
    // From when the answers show, as people did in the old ranked quiz: 2.2 s when right (the faster right answer wins a penalty).
    expect(median(0.6, true)).toBeGreaterThan(2_000);
    expect(median(0.6, true)).toBeLessThan(2_800);
  });

  it('never answers sooner than a person can, however the dice fall', () => {
    /** Random numbers in this order, again and again. The normal ones are made of two each. */
    const dice = (...values: number[]) => { let i = 0; return () => values[i++ % values.length]!; };
    // The quickest reading and almost no thinking: what fell below 550 ms now and then.
    const wild = 1 - 1e-12;
    const least = K.answerTimeMs(0.95, true, 0.7, dice(0, wild, 0.5, wild, 0.5));
    expect(least).toBe(600);
    expect(K.answerTimeMs(0.95, true, 0.7, dice(0.5, wild, 0.5, wild, 0.5))).toBeCloseTo(660);
    for (const a of [0, 0.25, 0.5, 0.75, wild]) for (const b of [0, 0.25, 0.5, 0.75]) for (const c of [0, 0.5, 0.9, wild]) for (const pace of [0.3, 0.7, 1, 2])
      expect(K.answerTimeMs(0.95, true, pace, dice(0.1, a, b, c, 0.5))).toBeGreaterThanOrEqual(600);
    // An ordinary answer is not touched by it: both normal numbers in the middle.
    expect(K.answerTimeMs(0.95, true, 1, dice(0.9, 0, 0, 0, 0))).toBeCloseTo(2200);
  });

  it('guesses a height within a few centimetres and an obscure fee far off, in numbers people type', () => {
    const misses = (value: number, guess: { error: number; bias: number }, miss: number) =>
      Array.from({ length: 2001 }, () => Math.abs(K.guessNumber({ value, step: 1 }, guess, miss) / value - 1)).sort((a, b) => a - b)[1000];
    expect(misses(183, { error: 0.02, bias: 0 }, 1)).toBeLessThan(0.03);
    expect(misses(47, { error: 0.4, bias: 0 }, 1)).toBeGreaterThan(0.25);
    expect(misses(47, { error: 0.4, bias: 0 }, 0.35)).toBeLessThan(misses(47, { error: 0.4, bias: 0 }, 1.5));
    for (let i = 0; i < 500; i += 1) expect(K.guessNumber({ value: 3, step: 1 }, { error: 0.6, bias: -0.3 }, 1.7)).toBeGreaterThan(0);
  });

  describe('never a number that makes no sense, however wild the guesses it learned from', () => {
    // What a few people typing "1" for a year do to what is learned.
    const junk = { error: 0.3, bias: -0.2 };
    const guesses = (value: number, en: string, unit = '', guess: { error: number; bias: number } | undefined = junk, miss = 1.7) =>
      Array.from({ length: 3000 }, () => K.guessNumber({ value, step: 1, prompt: { en }, unit: { en: unit } }, guess, miss, Math.random, 2026));

    it('a year: never in the future, near the real one, nearer the more recent it is', () => {
      for (const guess of [junk, undefined, { error: 0.005, bias: 0 }]) {
        const typed = guesses(2019, 'In which year did an invented striker win the golden boot?', '', guess);
        expect(Math.max(...typed)).toBeLessThanOrEqual(2026);
        expect(Math.min(...typed)).toBeGreaterThanOrEqual(2010);
        expect(typed.every(Number.isInteger)).toBe(true);
        expect(new Set(typed).size).toBeGreaterThan(5);
      }
      const old = guesses(1962, 'In which year was an invented club founded?');
      expect(Math.min(...old)).toBeGreaterThan(1930);
      expect(Math.max(...old)).toBeLessThan(1995);
    });

    it('a year still to come is a year too', () => {
      const typed = guesses(2030, 'In which year will the Moon Cup be on the far side?');
      expect(Math.min(...typed)).toBeGreaterThan(2020);
      expect(Math.max(...typed)).toBeLessThan(2040);
    });

    it('a World Cup year is a year with a World Cup', () => {
      const typed = new Set(guesses(2006, 'In which year did an invented country win the World Cup?'));
      expect([...typed].every((year) => (year - 1930) % 4 === 0 && year <= 2026)).toBe(true);
      expect(typed.size).toBeGreaterThan(2);
      // An ordinary year in a question that mentions one stays an ordinary year.
      expect(guesses(1998, 'In which year was the invented World Cup winner born?').some((year) => year % 2 === 1)).toBe(true);
    });

    it('learns no lean from junk: as many years early as late', () => {
      const typed = guesses(2000, 'In which year was an invented club founded?', '', { error: 0.1, bias: -0.1 }, 1);
      const early = typed.filter((year) => year < 2000).length / typed.length;
      const late = typed.filter((year) => year > 2000).length / typed.length;
      expect(Math.abs(early - late)).toBeLessThan(0.1);
    });

    it('knows the Club World Cup is yearly, and what the question itself says', () => {
      expect(guesses(2010, 'In which year did an invented club win the Club World Cup?').some((year) => year % 2 === 1)).toBe(true);
      expect(guesses(1982, 'An invented country hosted the 1974 World Cup. In which year did it host the World Cup again?')).not.toContain(1974);
      expect(guesses(71, 'The invented champions had 74 points. How many points did the runners-up get?')).not.toContain(74);
      expect(guesses(31, 'How many goals did an invented striker score in the 2031/32 season?', 'goals', junk, 1)).toContain(32);
    });

    it.each([
      ['a height', 181, 'How tall is an invented keeper?', 'cm', 160, 205],
      ['a minute', 89, 'In which minute did an invented striker score?', 'min', 1, 90],
      ['a minute of extra time', 113, 'In which minute did an invented striker score?', 'min', 1, 120],
      ['an age', 22, 'How old was an invented striker?', 'years', 16, 42],
      ['a shirt number', 19, 'What shirt number did an invented striker wear?', '', 1, 26],
      ['a season’s points', 97, 'How many points did an invented club get?', 'points', 40, 105],
      ['points without a unit', 97, 'How many points did an invented club get?', '', 40, 105],
      ['matches at one tournament', 6, 'How many matches did an invented striker play at the 2031 Invented Cup?', 'matches', 1, 8],
      ['matches at every World Cup', 19, 'How many World Cup matches did an invented striker play in a whole career?', 'matches', 5, 30],
      ['a record crowd', 150_000, 'What was the attendance of an invented final?', '', 15_000, 200_000],
      ['a crowd that looks like a year', 2031, 'What was the attendance of an invented final?', '', 2_031, 110_000],
      ['a year a crowd record was set in', 1994, 'When was the attendance record of an invented ground set?', '', 1980, 2010],
      ['a fee', 180, 'For how much did an invented striker move?', '€M', 70, 225],
      ['a crowd', 60_000, 'How many fans does an invented stadium hold?', 'fans', 15_000, 110_000],
      ['goals', 40, 'How many goals did an invented striker score?', 'goals', 14, 82],
      ['a count that looks like a year', 1999, 'How many goals did an invented league see?', '', 797, 4000],
    ])('%s', (_what, value, en, unit, least, most) => {
      const typed = guesses(value, en, unit, { error: 1.5, bias: 1 });
      expect(Math.min(...typed)).toBeGreaterThanOrEqual(least);
      expect(Math.max(...typed)).toBeLessThanOrEqual(most);
      expect(new Set(typed).size).toBeGreaterThan(5);
    });

    it('a stronger player is still nearer', () => {
      const off = (miss: number) => guesses(1990, 'In which year was an invented club founded?', '', junk, miss).reduce((sum, year) => sum + Math.abs(year - 1990), 0);
      expect(off(0.35)).toBeLessThan(off(1) * 0.6);
    });
  });

  it('has its own strong and weak categories, the same every match, its country among the strong', () => {
    expect(K.topicLean('u1', 'c1')).toBe(K.topicLean('u1', 'c1'));
    expect(K.topicLean('u1', 'c1')).not.toBe(K.topicLean('u2', 'c1'));
    expect(K.topicLean('u1', 'c1', { slug: 'la-liga', country: 'ES' })).toBeGreaterThan(K.topicLean('u1', 'c1', { slug: 'la-liga', country: 'TR' }));
    const average = (lean: number) => {
      let right = 0; let all = 0;
      for (let i = 0; i < 400; i += 1) { const [a, c] = botCategoryStats(['c1'], 0.5, { c1: lean }).c1 ?? [0, 0]; all += a; right += c; }
      return right / all;
    };
    expect(average(0.9)).toBeGreaterThan(average(-0.9) + 0.2);
  });
});

describe('how the crowd answers', () => {
  const row = { expected: [70, 20, 5, 5], picks: [0, 0, 0, 0], guess_error: null, guess_bias: null, guesses: 0, off_sum: 0, bias_sum: 0 };
  it('starts from the estimate and follows real answers as they come in', () => {
    expect(blendCrowd(row).options![0]).toBeCloseTo(0.7);
    expect(blendCrowd({ ...row, picks: [10, 10, 5, 0] }).options![0]).toBeCloseTo((0.7 * ESTIMATE_WEIGHT + 10) / (ESTIMATE_WEIGHT + 25));
    expect(blendCrowd({ ...row, picks: [100, 800, 50, 50] }).options![0]).toBeLessThan(0.13);
    expect(blendCrowd({ ...row, expected: null, picks: [1, 1, 0, 0] }).options).toBeNull();
    // 25 real guesses spread 0.4 around the truth: a typical miss of 0.674 × 0.4, weighed against the estimate's 0.1.
    expect(blendCrowd({ ...row, guess_error: 0.1, guess_bias: 0, guesses: 25, off_sum: 8, sq_sum: 25 * 0.16 }).guess!.error).toBeCloseTo((2.5 + 25 * 0.674 * 0.4) / 50);
    // Everybody 20 % high: they lean, they don't spread.
    expect(blendCrowd({ ...row, expected: null, guesses: 25, off_sum: 5, bias_sum: 5, sq_sum: 25 * 0.04 }).guess).toEqual({ error: 0, bias: 0.2 });
    // Which way people miss comes from them too: thought to guess high, they guess low.
    expect(blendCrowd({ ...row, guess_error: 0.3, guess_bias: 0.3, guesses: 975, off_sum: 200, bias_sum: -195 }).guess!.bias).toBeCloseTo(-0.1875);
  });
});

describe('the estimate is brought down to what people really manage', () => {
  const row = { expected: [70, 20, 5, 5], picks: [0, 0, 0, 0], guess_error: null, guess_bias: null, guesses: 0, off_sum: 0, bias_sum: 0 };
  it('lowers the right option, keeps the wrong ones in proportion, and lets real answers decide in the end', () => {
    const [right, ...wrong] = blendCrowd({ ...row, correct_index: 0 }).options!;
    expect(right).toBeCloseTo(reallyRight(0.7));
    expect(right).toBeLessThan(0.55);
    expect(wrong[0] / wrong[1]).toBeCloseTo(4);
    expect(right + wrong.reduce((a, b) => a + b, 0)).toBeCloseTo(1);
    expect(blendCrowd({ ...row, correct_index: 0, picks: [9_000, 500, 250, 250] }).options![0]).toBeGreaterThan(0.89);
    expect(blendCrowd({ ...row, expected: [100, 0, 0, 0], correct_index: 0 }).options!.reduce((a, b) => a + b, 0)).toBeCloseTo(1);
  });
  it('an easier question stays the easier one', () => {
    const steps = Array.from({ length: 21 }, (_, i) => reallyRight(i / 20));
    expect([...steps].sort((a, b) => a - b)).toEqual(steps);
  });
});

describe('a match records what its players answered', () => {
  const text = (t: string) => ({ en: t });
  const categories = Array.from({ length: 14 }, (_, i) => ({ id: `cat${i}`, name: text(`Category ${i}`), imageUrl: null, icon: null }));
  const mcqs = categories.flatMap((c) => Array.from({ length: 12 }, (_, n) => ({
    id: `${c.id}-q${n}`, categoryId: c.id, prompt: text(`Question ${n} of ${c.id}`), options: [text('a'), text('b'), text('c'), text('d')], correctIndex: n % 4,
  })));
  const content = zoneMatchPackSchema.parse({
    seed: 7, categories, mcqs, fallback: mcqs.slice(0, 20).map((q) => q.id),
    numerics: Array.from({ length: 8 }, (_, i) => ({ id: `n${i}`, prompt: text(`Invented number ${i}?`), unit: text('units'), value: 10 + i, step: 1, precision: 0 })),
    rules: { counters: false, downsides: false, attackerWinsTies: false, energy: false, hiddenLoadouts: false, bicycle: 'comeback' },
  });

  it('each seat’s own pick per question and how far off its numbers were, never shown in a view', () => {
    let s = startMatch(2, content, 0);
    let now = 0;
    const drivers = [0, 1].map(() => ({ botUserId: 'b1', running: null, timer: null, lease: null, planned: new Map<string, number>(), startedAt: 0, play: null, mind: null }));
    for (let i = 0; i < 20_000 && s.phase === 'match'; i += 1) {
      if (now >= s.deadline) { s = tick(s, content, now); continue; }
      for (const seat of [0, 1]) {
        const cmd = zoneBotInternals.decide(viewOf(s, content, seat, 'en'), content, drivers[seat], now);
        if (cmd) { const r = applyCommand(s, content, seat, cmd, now); if (!r.error) s = r.state; }
      }
      now += 700;
    }
    expect(s.phase).toBe('over');
    const answers = itemAnswers(s, content);
    const picks = answers.flatMap((a) => ('pick' in a ? [a] : []));
    expect(picks.length).toBeGreaterThan(8);
    expect(picks.every((a) => a.pick >= 0 && a.pick <= 3 && mcqs.some((q) => q.id === a.itemId))).toBe(true);
    expect(new Set(answers.map((a) => `${a.itemId}|${a.seat}`)).size).toBe(answers.length);
    expect(JSON.stringify(viewOf(s, content, 0, 'en'))).not.toContain('"picks"');
  });
});

describe('a bot answers in good time', () => {
  const { decide, nextStepMs } = zoneBotInternals;
  const driver = () => ({ botUserId: 'b1', running: null, timer: null, lease: null, planned: new Map<string, number>(), startedAt: 0, play: null, mind: null });

  /** When its moves land, looking as the driver does (Infinity: the clock ran out on it). */
  const play = (view: unknown, content: unknown, end: number) => Array.from({ length: 4000 }, () => {
    const d = driver();
    let now = Math.random() * 1500;
    while (!decide(view as Parameters<typeof decide>[0], content as Parameters<typeof decide>[1], d, now)) {
      now += nextStepMs(d.planned.values(), now);
      if (now > end) return Infinity;
    }
    return now;
  }).sort((a, b) => a - b);
  const share = (times: number[], test: (t: number) => boolean) => times.filter(test).length / times.length;
  const prompt = { en: 'An invented question?' };

  it('like people: mostly early, now and then in the last second, once in a while not at all', () => {
    const times = play({
      phase: 'match', question: { prompt: prompt.en },
      match: { stage: 'play', battleStep: 'mcq', duelNo: 1, mcq: { key: 'k', startedAt: 0, deadline: MCQ_MS, answers: { player: null, opponent: null }, firstMiss: { player: null, opponent: null } } },
    }, { mcqs: [{ id: 'q', categoryId: 'c', prompt, correctIndex: 0, options: [] }], numerics: [], categories: [] }, MCQ_MS);
    expect(times[2000]).toBeGreaterThan(2_300);
    expect(times[2000]).toBeLessThan(3_500);
    expect(share(times, (t) => t < 1_000)).toBeLessThan(0.08);
    const last = share(times, (t) => t > MCQ_MS - 1000 && t <= MCQ_MS);
    expect(last).toBeGreaterThan(0.02);
    expect(last).toBeLessThan(0.13);
    const none = share(times, (t) => t === Infinity);
    expect(none).toBeGreaterThan(0.01);
    expect(none).toBeLessThan(0.08);
  });

  it('takes people’s time over a number: about eight seconds of its fifteen', () => {
    const times = play({
      phase: 'match',
      match: { stage: 'play', battleStep: 'numeric', duelNo: 1, numeric: { key: 'n', startedAt: 0, deadline: NUMERIC_MS, result: null, question: { prompt }, guesses: { player: { value: null }, opponent: { value: null } } } },
    }, { mcqs: [], numerics: [{ id: 'n', prompt, value: 40, step: 1 }], categories: [] }, NUMERIC_MS);
    expect(times[0]).toBeGreaterThan(4_000);
    expect(times[2000]).toBeGreaterThan(7_300);
    expect(times[2000]).toBeLessThan(9_500);
    expect(share(times, (t) => t === Infinity)).toBeLessThan(0.06);
  });

  it('a quick player is quick in every match', () => {
    expect(K.tempoOf('someone')).toBe(K.tempoOf('someone'));
    const tempos = Array.from({ length: 200 }, (_, i) => K.tempoOf(`player-${i}`));
    expect(Math.min(...tempos)).toBeLessThan(0.75);
    expect(Math.max(...tempos)).toBeGreaterThan(1.35);
    expect(Math.max(...tempos)).toBeLessThan(1.6);
  });

  it('looks again right when a planned move is due', () => {
    expect(nextStepMs([0.4, 900, 1_300], 1_000)).toBe(300);
    expect(nextStepMs([0.4, 900], 1_000)).toBeGreaterThanOrEqual(1_100);
  });
});

describe('a roster bot keeps its category history', () => {
  it('shows the same record in every match on a day, and never less on a later day', () => {
    const day = Date.UTC(2026, 11, 21, 12);
    const a = botCategoryStats(['c1', 'c2', 'c3'], 0.5, {}, 'bot-1', day);
    expect(botCategoryStats(['c1', 'c2', 'c3'], 0.5, {}, 'bot-1', day + 3_600_000)).toEqual(a);
    const later = botCategoryStats(['c1', 'c2', 'c3'], 0.5, {}, 'bot-1', day + 30 * 86_400_000);
    for (const [id, [answered]] of Object.entries(a)) expect(later[id]![0]).toBeGreaterThanOrEqual(answered);
  });
});
