import { describe, expect, it } from 'vitest';
import '../setup.js';
import { candidateItem, checkedOf, inLetters, inventedGoal, keyOf, localizedOf, officialPageFor, type Tier } from './minuto-hq.fixtures.js';

const {
  minutoGoal, findMinutoDay, clashBlock, PREFERENCE_PAIRS, SEARCH_DEADLINE_MS, daysNeed, capToRoom, possibleDays, parseCandidates, goalLine, sameScorer, officialRecord, nameProblem, namesMinuteValue,
  MINUTO_PATTERN, MINUTO_PER_DAY, heldForWord, withoutHeld,
} = await import('../../src/modules/harness/harness.days.minuto.js');
const { roundsToOrder, minutoOrder } = await import('../../src/modules/harness/harness.days.js');
const { parseDayFile, checkGoal } = await import('../../src/modules/minuto/minuto.seed.js');
const { minuteLeaks } = await import('../../src/modules/minuto/minuto.goal.js');
const { dayNumber } = await import('../../src/modules/minuto/minuto.days.js');

type Candidate = Parameters<typeof findMinutoDay>[0] extends ReadonlyMap<string, readonly (infer C)[]> ? C : never;
const pickDay = (u: ReturnType<typeof usable>, substitute = false) => findMinutoDay(u as never, substitute).picks;

const row = (i: number, tier: Tier) => ({ id: `r${i}`, number: i, difficulty: tier, subject_key: keyOf(inventedGoal(i, tier)), checked: null, localized: null });
const usable = (goals: Array<ReturnType<typeof inventedGoal>>) => {
  const out = new Map<'easy' | 'medium' | 'hard', Candidate[]>([['easy', []], ['medium', []], ['hard', []]]);
  goals.forEach((goal, age) => out.get(goal.tier as Tier)!.push({ row: row(age, goal.tier as Tier), goal: goal as never, age }));
  return out;
};
const mix = (n: { easy: number; medium: number; hard: number }, start = 0) => {
  const goals = [];
  let i = start;
  for (const tier of ['easy', 'medium', 'hard'] as const) for (let k = 0; k < n[tier]; k++) goals.push(inventedGoal(i++, tier));
  return goals;
};

describe('day builder: Minuto', () => {
  it.each(['it', 'id', 'ar'])('refuses a round without %s, missing or empty', (locale) => {
    const goal = inventedGoal(3, 'easy');
    const data = localizedOf(goal);
    const row = data.away;
    delete (row as Record<string, string>)[locale];
    expect(minutoGoal(goal, checkedOf(goal), data).ok).toBe(false);
    (row as Record<string, string>)[locale] = '   ';
    expect(minutoGoal(goal, checkedOf(goal), data).ok).toBe(false);
  });

  it('wants a scorer in the letters of the language, from the candidates file and from the Localizer', () => {
    const goal = inventedGoal(3, 'easy');
    const latin = { ...goal, scorer: { ...goal.scorer, name: { ...goal.scorer.name, ka: goal.scorer.name.en } } };
    expect(parseCandidates({ game: 'minuto', items: [candidateItem(latin), candidateItem(inventedGoal(4, 'easy'))] }, { minFame: 0 })).toMatchObject({ badNames: 1, rows: [{ key: keyOf(inventedGoal(4, 'easy')) }] });
    expect(minutoGoal(latin, checkedOf(latin), { ...localizedOf(latin) })).toEqual({ ok: false, why: 'the scorer stands in Latin letters in ka' });
    const data = localizedOf(goal);
    (data.scorer as Record<string, string>).el = goal.scorer.name.en;
    expect(minutoGoal(goal, checkedOf(goal), data)).toEqual({ ok: false, why: 'the scorer stands in Latin letters in el' });
    // Mending the letters after the check loses nothing; another man does.
    expect(minutoGoal(goal, checkedOf(latin), localizedOf(goal)).ok).toBe(true);
    const other = { ...latin, scorer: { ...latin.scorer, name: { ...latin.scorer.name, en: 'Darro Else' } } };
    expect(minutoGoal(goal, checkedOf(other), localizedOf(goal))).toEqual({ ok: false, why: 'the candidate changed after its check' });
  });

  it('builds days of four easy, four medium and two hard goals, easy first', () => {
    expect(MINUTO_PATTERN).toEqual(['easy', 'easy', 'easy', 'easy', 'medium', 'medium', 'medium', 'medium', 'hard', 'hard']);
    expect(MINUTO_PER_DAY).toEqual({ easy: 4, medium: 4, hard: 2 });
  });

  it('takes the goal and its minute from the candidate, and only the added names from the round', () => {
    const goal = inventedGoal(3, 'easy');
    const made = minutoGoal(goal, checkedOf(goal), localizedOf(goal));
    if (!made.ok) throw new Error(made.why);
    expect(made.goal.minute).toEqual(goal.minute);
    expect(made.goal.scorer.name).toMatchObject({ en: goal.scorer.name.en, ka: goal.scorer.name.ka, ru: inLetters(`${goal.scorer.name.en} ru`, 'ru'), el: inLetters(`${goal.scorer.name.en} el`, 'el') });
    expect(made.goal.home.name.fr).toBe(`${goal.home.name.en} fr`);
    // A round that tries to carry another English name, or another minute, changes nothing: the candidate is the truth.
    const tampered = { ...localizedOf(goal), scorer: { ...localizedOf(goal).scorer, en: 'Someone Else' } };
    const again = minutoGoal(goal, checkedOf(goal), tampered);
    expect(again.ok && again.goal.scorer.name.en).toBe(goal.scorer.name.en);
  });

  it('refuses a round whose checked goal or official minute is not the candidate\'s', () => {
    const goal = inventedGoal(4, 'medium');
    const later = { ...goal.minute, base: goal.minute.base + 1 };
    expect(minutoGoal(goal, { ...checkedOf(goal), goal: { ...goal, minute: later } }, localizedOf(goal))).toEqual({ ok: false, why: 'the checked minute is not the candidate\'s' });
    expect(minutoGoal(goal, { ...checkedOf(goal), official: { ...checkedOf(goal).official, minute: later } }, localizedOf(goal))).toEqual({ ok: false, why: 'no official minute equal to the candidate\'s was recorded' });
    expect(minutoGoal(goal, { goal }, localizedOf(goal))).toEqual({ ok: false, why: 'no official minute equal to the candidate\'s was recorded' });
    expect(minutoGoal(goal, checkedOf(inventedGoal(5, 'medium')), localizedOf(goal))).toEqual({ ok: false, why: 'the checked goal is not its candidate' });
    expect(minutoGoal({ ...goal, minute: { base: 200, added: 0 } }, checkedOf(goal), localizedOf(goal)).ok).toBe(false);
  });

  it('refuses names that are missing, too long, or give the minute away', () => {
    const goal = inventedGoal(6, 'hard', { minute: { base: 47, added: 0 } });
    const missing = localizedOf(goal);
    delete (missing.away as Record<string, string>).de;
    expect(minutoGoal(goal, checkedOf(goal), missing)).toEqual({ ok: false, why: 'the away team has no name in de, or one too long' });
    const long = localizedOf(goal);
    long.scorer.el = 'x'.repeat(81);
    expect(minutoGoal(goal, checkedOf(goal), long)).toEqual({ ok: false, why: 'the scorer has no name in el, or one too long' });
    const leak = localizedOf(goal);
    leak.home.ru = 'Клуб 47';
    const made = minutoGoal(goal, checkedOf(goal), leak);
    expect(made.ok).toBe(false);
    // A number the name does not have is refused before the seed's own check (which refuses the minute too).
    expect(!made.ok && made.why).toBe('the home team name in ru has a number that is not in the name');
  });

  it('picks ten goals in the day\'s order, oldest first, and a stored day passes the game\'s own checks', () => {
    const goals = mix({ easy: 6, medium: 5, hard: 3 });
    const picks = pickDay(usable(goals));
    expect(picks?.map((p) => p.goal.tier)).toEqual([...MINUTO_PATTERN]);
    expect(picks?.map((p) => p.age)).toEqual([0, 1, 2, 3, 6, 7, 8, 9, 11, 12]);
    const day = '2027-01-05';
    const parsed = parseDayFile(day, { day, number: dayNumber(day), goals: picks!.map((p) => p.goal) });
    expect(parsed.goals).toHaveLength(10);
  });

  it('never puts two goals of one match, or two by one scorer, in a day; the competition limit is only a preference', () => {
    const sameMatch = [inventedGoal(0, 'easy'), inventedGoal(1, 'easy', { match: 0 }), ...mix({ easy: 4, medium: 4, hard: 2 }, 10)];
    const picks = pickDay(usable(sameMatch))!;
    expect(picks.filter((p) => p.goal.date === sameMatch[0]!.date && p.goal.home.name.en === sameMatch[0]!.home.name.en)).toHaveLength(1);
    const sameScorer = [inventedGoal(0, 'easy'), inventedGoal(1, 'easy', { scorer: 0 }), ...mix({ easy: 3, medium: 4, hard: 2 }, 10)];
    expect(pickDay(usable(sameScorer))!.map((p) => p.age).filter((age) => age < 2)).toEqual([0]);
    // One easy goal short once the clash is taken out: no day.
    expect(pickDay(usable([inventedGoal(0, 'easy'), inventedGoal(1, 'easy', { scorer: 0 }), ...mix({ easy: 2, medium: 4, hard: 2 }, 10)]))).toBeNull();
    // Ten goals of one competition: a day all the same (the limit never costs a day).
    const oneComp = mix({ easy: 4, medium: 4, hard: 2 }).map((g, i) => ({ ...inventedGoal(i, g.tier as Tier, { comp: 'CL' }) }));
    expect(pickDay(usable(oneComp))).toHaveLength(10);
    // With other competitions waiting, the preference holds.
    const mixed = [...oneComp, ...mix({ easy: 4, medium: 4, hard: 2 }, 100)];
    expect(pickDay(usable(mixed))!.filter((p) => p.goal.comp === 'CL').length).toBeLessThanOrEqual(5);
  });

  it('finds a day when one exists, and a plain "no" when none does', () => {
    // Six easy, twelve medium, two hard; the two hard goals are by the scorers of the two oldest easy goals.
    const goals = [
      ...Array.from({ length: 6 }, (_, i) => inventedGoal(i, 'easy')),
      ...Array.from({ length: 12 }, (_, i) => inventedGoal(20 + i, 'medium')),
      inventedGoal(40, 'hard', { scorer: 0 }), inventedGoal(41, 'hard', { scorer: 1 }),
    ];
    const found = pickDay(usable(goals))!;
    expect(found.map((p) => p.goal.tier)).toEqual([...MINUTO_PATTERN]);
    expect(found.slice(0, 4).map((p) => p.age)).toEqual([2, 3, 4, 5]);
    expect(pickDay(usable(goals.slice(0, 17)))).toBeNull();
  });

  it('matches a brute force on random goal sets: a day exactly when one exists, fewest substitutes, never a broken rule', () => {
    let seed = 20261201;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor(seed / 65536) % n;
    };
    const comps = ['CL', 'EURO', 'COPA'] as const;
    const key = (g: { date: string; home: { name: { en: string } }; away: { name: { en: string } }; scorer: { name: { en: string } } }) =>
      ({ m: `${g.date}|${g.home.name.en}|${g.away.name.en}`, s: g.scorer.name.en });
    const clashes = (x: ReturnType<typeof inventedGoal>, y: ReturnType<typeof inventedGoal>) => key(x).m === key(y).m || key(x).s === key(y).s;
    const subsets = <T,>(list: T[], k: number): T[][] => (k === 0 ? [[]] : list.flatMap((x, i) => subsets(list.slice(i + 1), k - 1).map((rest) => [x, ...rest])));
    const brute = (goals: Array<ReturnType<typeof inventedGoal>>, substitute: boolean) => {
      const by = (t: Tier) => goals.filter((g) => g.tier === t);
      for (let s = 0; s <= (substitute ? 4 : 0); s++) {
        for (const e of subsets(by('easy'), 4 - s)) for (const m of subsets(by('medium'), 4 + s)) for (const h of subsets(by('hard'), 2)) {
          const day = [...e, ...m, ...h];
          if (day.every((x, i) => day.every((y, j) => i === j || !clashes(x, y)))) return s;
        }
      }
      return null;
    };
    // Whether a day at exactly `s` substitutes meets the competition preference (at most 5 of one competition).
    const compliantAt = (goals: Array<ReturnType<typeof inventedGoal>>, s: number) => {
      const by = (t: Tier) => goals.filter((g) => g.tier === t);
      for (const e of subsets(by('easy'), 4 - s)) for (const m of subsets(by('medium'), 4 + s)) for (const h of subsets(by('hard'), 2)) {
        const day = [...e, ...m, ...h];
        if (!day.every((x, i) => day.every((y, j) => i === j || !clashes(x, y)))) continue;
        if (comps.every((c) => day.filter((g) => g.comp === c).length <= 5)) return true;
      }
      return false;
    };
    let missedPreference = 0;
    let days = 0;
    let none = 0;
    for (let run = 0; run < 1500; run++) {
      const goals: Array<ReturnType<typeof inventedGoal>> = [];
      const sizes = { easy: 2 + rand(5), medium: 3 + rand(6), hard: 1 + rand(4) };
      let i = 0;
      for (const tier of ['easy', 'medium', 'hard'] as const) {
        for (let k = 0; k < sizes[tier]; k++) goals.push(inventedGoal(1000 + run * 40 + i++, tier, { scorer: 5000 + rand(20), match: 7000 + rand(20), comp: comps[rand(3)] }));
      }
      const substitute = rand(2) === 1;
      const want = brute(goals, substitute);
      const got = findMinutoDay(usable(goals) as never, substitute);
      if (want === null) {
        expect(got.picks).toBeNull();
        // A proved "no day", not a timeout.
        expect(got.undecided).toBeUndefined();
        none++;
        continue;
      }
      days++;
      expect(got.picks).not.toBeNull();
      expect(got.substituted).toBe(want);
      const picks = got.picks!;
      // Hard rules: the counts in the day's order, no goal twice, no shared match or scorer.
      expect(picks.map((p) => p.goal.tier)).toEqual([...Array(4 - want).fill('easy'), ...Array(4 + want).fill('medium'), 'hard', 'hard']);
      expect(new Set(picks).size).toBe(10);
      for (const [x, p] of picks.entries()) for (const [y, q] of picks.entries()) if (x !== y) expect(clashes(p.goal as never, q.goal as never)).toBe(false);
      // The preference: met whenever some day with the same number of substitutes meets it.
      if (comps.some((c) => picks.filter((p) => p.goal.comp === c).length > 5) && compliantAt(goals, want)) missedPreference++;
    }
    // The random sets cover both answers.
    expect(days).toBeGreaterThan(100);
    expect(none).toBeGreaterThan(100);
    expect(missedPreference).toBe(0);
  });

  it('decides the hard cases from the reviews at once', () => {
    // Hubs: every goal has one of 6 hub scorers or 3 hub matches (16/16/8): ten goals cannot avoid sharing one. No day.
    let n = 0;
    const hub = (tier: Tier, k: number) => {
      const i = 3000 + n++;
      return k % 3 === 0 ? inventedGoal(i, tier, { match: 9000 + (k % 3), scorer: 8000 + i }) : inventedGoal(i, tier, { scorer: 9100 + (k % 6), match: 8000 + i });
    };
    const hubs = [...Array.from({ length: 16 }, (_, k) => hub('easy', k)), ...Array.from({ length: 16 }, (_, k) => hub('medium', k + 1)), ...Array.from({ length: 8 }, (_, k) => hub('hard', k + 2))];
    for (const substitute of [false, true]) {
      const t0 = Date.now();
      expect(findMinutoDay(usable(hubs) as never, substitute).picks).toBeNull();
      expect(Date.now() - t0).toBeLessThan(2000);
    }
    // Codex's case: easy oldest by X, 13 more easy by unique scorers; medium A-E x3 then A; hard A,B,C,D,E,A,B,C,D,X.
    // While easy X is taken, medium and hard need six scorers and have five; the day without it exists.
    const scorers = { A: 9201, B: 9202, C: 9203, D: 9204, E: 9205, X: 9206 } as const;
    let j = 0;
    const g = (tier: Tier, scorer: number) => inventedGoal(4000 + j++, tier, { scorer, comp: 'CL' });
    const easy = [g('easy', scorers.X), ...Array.from({ length: 13 }, (_, k) => g('easy', 9300 + k))];
    const medium = [...['A', 'B', 'C', 'D', 'E', 'A', 'B', 'C', 'D', 'E', 'A', 'B', 'C', 'D', 'E', 'A'].map((x) => g('medium', scorers[x as keyof typeof scorers]))];
    const hard = ['A', 'B', 'C', 'D', 'E', 'A', 'B', 'C', 'D', 'X'].map((x) => g('hard', scorers[x as keyof typeof scorers]));
    const t1 = Date.now();
    const found = findMinutoDay(usable([...easy, ...medium, ...hard]) as never, false);
    expect(Date.now() - t1).toBeLessThan(2000);
    expect(found.picks).not.toBeNull();
    expect(found.picks!.some((p) => p.goal.scorer.name.en === easy[0]!.scorer.name.en && p.goal.tier === 'easy')).toBe(false);
    // Easy with only three different scorers: one substitute is the answer (the up-front check is per number of substitutes).
    const three = [inventedGoal(5000, 'easy', { scorer: 9400 }), inventedGoal(5001, 'easy', { scorer: 9400 }), inventedGoal(5002, 'easy', { scorer: 9401 }), inventedGoal(5003, 'easy', { scorer: 9402 }),
      ...Array.from({ length: 5 }, (_, k) => inventedGoal(5010 + k, 'medium')), inventedGoal(5020, 'hard'), inventedGoal(5021, 'hard')];
    expect(findMinutoDay(usable(three) as never, true).substituted).toBe(1);
    expect(findMinutoDay(usable(three) as never, false).picks).toBeNull();
  });

  it('never orders past the open-round limit, however the shares round', () => {
    // Three days missing, no easy goals left, room for 40.
    const need = daysNeed(3, 0);
    const first = capToRoom(roundsToOrder(1, { easy: 0, medium: 0, hard: 0 }, 40, need), 40);
    expect(first).toEqual({ easy: 0, medium: 24, hard: 6 });
    const second = roundsToOrder(1, first, 40, need);
    const capped = capToRoom(second, 40 - 30);
    expect(capped.easy + capped.medium + capped.hard).toBeLessThanOrEqual(10);
    expect(capToRoom({ easy: 5, medium: 5, hard: 3 }, 10)).toEqual({ easy: 4, medium: 4, hard: 2 });
    expect(capToRoom({ easy: 2, medium: 2, hard: 1 }, 40)).toEqual({ easy: 2, medium: 2, hard: 1 });
    expect(capToRoom({ easy: 2, medium: 2, hard: 1 }, -3)).toEqual({ easy: 0, medium: 0, hard: 0 });
  });

  it('gives the easy places easy goals cannot fill to medium goals, and only those', () => {
    expect(daysNeed(3, 12)).toEqual({ easy: 12, medium: 12, hard: 6 });
    expect(daysNeed(3, 5)).toEqual({ easy: 5, medium: 19, hard: 6 });
    expect(daysNeed(3, 0)).toEqual({ easy: 0, medium: 24, hard: 6 });
    expect(daysNeed(0, 0)).toEqual({ easy: 0, medium: 0, hard: 0 });
  });

  it('lets medium goals take easy places once easy has run out, after every easy goal, never twice', () => {
    const goals = mix({ easy: 2, medium: 7, hard: 2 });
    expect(findMinutoDay(usable(goals), false).picks).toBeNull();
    const picks = findMinutoDay(usable(goals), true).picks!;
    expect(picks.map((p) => p.goal.tier)).toEqual(['easy', 'easy', 'medium', 'medium', 'medium', 'medium', 'medium', 'medium', 'hard', 'hard']);
    expect(new Set(picks.map((p) => p.row.id)).size).toBe(10);
    // The two easy goals come first in the easy places; medium goals take the other two.
    expect(picks.slice(0, 2).map((p) => p.age)).toEqual([0, 1]);
    expect(picks.slice(2, 4).every((p) => p.goal.tier === 'medium')).toBe(true);
    // Too few medium goals for both their own places and the easy ones: no day.
    expect(findMinutoDay(usable(mix({ easy: 1, medium: 6, hard: 2 })), true).picks).toBeNull();
    expect(possibleDays({ easy: 0, medium: 0, hard: 0 }, { easy: 2, medium: 30, hard: 10 }, MINUTO_PER_DAY, true)).toBe(4);
    expect(possibleDays({ easy: 0, medium: 0, hard: 0 }, { easy: 2, medium: 30, hard: 10 })).toBe(0);
    expect(possibleDays({ easy: 0, medium: 0, hard: 0 }, { easy: 40, medium: 9, hard: 10 }, MINUTO_PER_DAY, true)).toBe(2);
  });

  it('works out how many days the goals can still make', () => {
    expect(possibleDays({ easy: 3, medium: 0, hard: 0 }, { easy: 81, medium: 227, hard: 248 })).toBe(21);
    expect(possibleDays({ easy: 0, medium: 9, hard: 9 }, { easy: 0, medium: 100, hard: 100 })).toBe(0);
  });

  it('reads a candidates file only when every goal is valid and carries its official minute', () => {
    const goals = [inventedGoal(1, 'easy'), inventedGoal(2, 'hard')];
    const file = { game: 'minuto', items: goals.map((g, i) => candidateItem(g, 10 + i * 5)) };
    const { rows, belowFloor } = parseCandidates(file, { minFame: 12 });
    expect(belowFloor).toBe(1);
    expect(rows.map((r) => [r.key, r.tier, r.fame])).toEqual([[keyOf(goals[1]!), 'hard', 15]]);
    expect(rows[0]!.official.minute).toEqual(goals[1]!.minute);
    const bad = (mutate: (item: ReturnType<typeof candidateItem>) => void) => {
      const items = goals.map((g) => candidateItem(g));
      mutate(items[1]!);
      return () => parseCandidates({ game: 'minuto', items }, { minFame: 0 });
    };
    expect(bad((it) => { it.official.minute = { base: it.goal.minute.base + 1, added: 0 }; })).toThrow('item 1: no official minute equal to the goal\'s');
    expect(bad((it) => { delete (it as { official?: unknown }).official; })).toThrow('item 1: no official minute equal to the goal\'s');
    expect(bad((it) => { it.official.source = 'http://example.org'; })).toThrow('item 1: the official minute has no page');
    expect(bad((it) => { it.key = 'other'; })).toThrow('item 1: key must be the goal id without hyphens');
    expect(bad((it) => { it.checks = ['wikipedia_en']; })).toThrow('item 1: checks must name the two sources that agree on the goal');
    expect(bad((it) => { it.sources = []; })).toThrow('item 1: sources must give at least one page');
    expect(bad((it) => Object.assign(it, candidateItem(goals[0]!)))).toThrow('item 1: the same goal twice');
    expect(bad((it) => { (it.goal as { minute: unknown }).minute = { base: 140, added: 0 }; })).toThrow(/^item 1: invalid/);
    expect(() => parseCandidates({ game: 'pistas', items: [] }, { minFame: 0 })).toThrow('candidates file game must be "minuto"');
  });

  it('describes a goal to the planner without its minute', () => {
    const goal = inventedGoal(7, 'easy', { minute: { base: 61, added: 0 } });
    const line = goalLine(goal as never);
    expect(line).toBe(`CL 2019 semi, ${goal.date}: ${goal.home.name.en} 2–1 ${goal.away.name.en}; ${goal.scorer.name.en} made it 1–0`);
    expect(line).not.toMatch(/61/);
  });

  it('a day uses every easy goal it can: the competition preference gives way within a number of substitutes, never for one', () => {
    // Four easy and two hard goals of one competition, five medium of another: a day with all four easy goals has six
    // of one competition (the preference gives way), and is still better than one with three easy goals.
    const easy = Array.from({ length: 4 }, (_, i) => inventedGoal(i, 'easy', { comp: 'CL' }));
    const hard = Array.from({ length: 2 }, (_, i) => inventedGoal(10 + i, 'hard', { comp: 'CL' }));
    const medium = Array.from({ length: 5 }, (_, i) => inventedGoal(20 + i, 'medium', { comp: 'EURO' }));
    const found = findMinutoDay(usable([...easy, ...medium, ...hard]), true);
    expect(found.picks!.slice(0, 4).map((p) => p.goal.tier)).toEqual(['easy', 'easy', 'easy', 'easy']);
    // With other competitions to choose from, the preference holds as before.
    expect(findMinutoDay(usable([...easy, ...medium, ...hard, ...mix({ easy: 0, medium: 0, hard: 2 }, 40).map((g, i) => inventedGoal(40 + i, 'hard', { comp: 'COPA' }))]), true).picks!
      .filter((p) => p.goal.comp === 'CL').length).toBeLessThanOrEqual(5);
  });

  it('finds a day when the competition preference cannot be met by any day, however long that search is', () => {
    // 16 easy goals of one competition, 16 medium and 8 hard of another, all from different matches and scorers: every
    // day has six of the second competition, so the preference fails everywhere; the relaxed search finds a day at once.
    const goals = [
      ...Array.from({ length: 16 }, (_, i) => inventedGoal(i, 'easy', { comp: 'EURO' })),
      ...Array.from({ length: 16 }, (_, i) => inventedGoal(100 + i, 'medium', { comp: 'CL' })),
      ...Array.from({ length: 8 }, (_, i) => inventedGoal(200 + i, 'hard', { comp: 'CL' })),
    ];
    const found = findMinutoDay(usable(goals), false);
    expect(found.picks?.map((p) => p.goal.tier)).toEqual([...MINUTO_PATTERN]);
    // The same, with seven hard goals by the oldest easy goal's scorer: only a day without that easy goal exists.
    const crowded = [...goals.slice(0, 32), ...Array.from({ length: 7 }, (_, i) => inventedGoal(200 + i, 'hard', { comp: 'CL', scorer: 0 })), inventedGoal(207, 'hard', { comp: 'CL' })];
    for (const substitute of [false, true]) {
      const day = findMinutoDay(usable(crowded), substitute);
      expect(day.picks?.map((p) => p.goal.tier)).toEqual([...MINUTO_PATTERN]);
      expect(day.picks!.some((p) => p.age === 0)).toBe(false);
    }
    // Six hard goals by the oldest easy goal's scorer and two by one other scorer: only one hard goal of that other
    // scorer can be in a day, so the day leaves out the oldest easy goal, found at once.
    const pair = [...goals.slice(0, 32), ...Array.from({ length: 6 }, (_, i) => inventedGoal(400 + i, 'hard', { comp: 'CL', scorer: 0 })), ...Array.from({ length: 2 }, (_, i) => inventedGoal(410 + i, 'hard', { comp: 'CL', scorer: 777 + i * 0 }))];
    for (const substitute of [false, true]) {
      const t0 = Date.now();
      const day = findMinutoDay(usable(pair), substitute);
      expect(day.picks?.map((p) => p.goal.tier)).toEqual([...MINUTO_PATTERN]);
      expect(Date.now() - t0).toBeLessThan(1000);
    }
    // Every hard goal by one scorer: no day can have two, which is known at once (never a long search in a transaction).
    const oneScorer = [...goals.slice(0, 32), ...Array.from({ length: 8 }, (_, i) => inventedGoal(300 + i, 'hard', { comp: 'CL', scorer: 999 }))];
    const started = Date.now();
    expect(findMinutoDay(usable(oneScorer), true).picks).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('orders the next day first, so a full open-round limit never stalls the calendar', () => {
    // 21 days missing; 5 easy candidates, 200 medium, 42 hard; room for 40; pool top-up off.
    const none = { easy: 0, medium: 0, hard: 0 };
    let open = { ...none };
    let left = { easy: 5, medium: 200, hard: 42 };
    for (let round = 0; round < 6; round++) {
      const want = minutoOrder(Math.min(21, possibleDays(open, left, MINUTO_PER_DAY, true)), open, left, 40);
      for (const d of ['easy', 'medium', 'hard'] as const) {
        open[d] += want[d];
        left[d] -= want[d];
      }
      expect(open.easy + open.medium + open.hard).toBeLessThanOrEqual(40);
    }
    // The orders end with the limit full, and the goals on their way make a day: all four easy places have an easy goal.
    expect(open.easy + open.medium + open.hard).toBe(40);
    expect(open.easy).toBeGreaterThanOrEqual(4);
    expect(open.medium).toBeGreaterThanOrEqual(4);
    expect(open.hard).toBeGreaterThanOrEqual(2);
    // Once the last easy candidates are few, the next day still gets them (then medium takes the other easy places).
    open = { easy: 0, medium: 25, hard: 5 };
    left = { easy: 1, medium: 170, hard: 35 };
    expect(minutoOrder(20, open, left, 40).easy).toBe(1);
    // Never past the room, and nothing when no day is missing.
    expect(minutoOrder(5, { easy: 20, medium: 15, hard: 5 }, left, 40)).toEqual(none);
    expect(minutoOrder(0, none, left, 40)).toEqual(none);
  });

  it('refuses a ready goal unless the whole official verdict matches its candidate', () => {
    const goal = inventedGoal(8, 'easy', { comp: 'CL' });
    const ok = checkedOf(goal);
    expect(minutoGoal(goal, ok, localizedOf(goal)).ok).toBe(true);
    const with_ = (over: Record<string, unknown>) => minutoGoal(goal, { ...ok, official: { ...ok.official, ...over } }, localizedOf(goal));
    const why = (over: Record<string, unknown>) => {
      const r = with_(over);
      return r.ok ? null : r.why;
    };
    // Just the right minute and any page is not a verdict.
    expect(minutoGoal(goal, { goal, official: { minute: goal.minute, source: 'https://example.org/' } }, localizedOf(goal)).ok).toBe(false);
    expect(why({ source: 'https://example.org/' })).toBe('the official minute is not from the organiser\'s record of this match');
    expect(why({ source: 'https://www.uefa.com/' })).toBe('the official minute is not from the organiser\'s record of this match');
    expect(why({ source: officialPageFor('FIWC') })).toBe('the official minute is not from the organiser\'s record of this match');
    expect(why({ own_goal: undefined })).toBe('the official record does not say it is not an own goal');
    expect(why({ own_goal: true })).toBe('the official record does not say it is not an own goal');
    expect(why({ penalty: undefined })).toBe('the official record differs on whether it was a penalty');
    expect(why({ penalty: !goal.penalty })).toBe('the official record differs on whether it was a penalty');
    expect(why({ scorer: '' })).toBe('the official record credits another scorer');
    expect(why({ scorer: `${goal.scorer.name.en.split(' ')[1]} Rowan` })).toBe('the official record credits another scorer');
    expect(why({ score: [3, 1] })).toBe('the official record has another score');
    expect(why({ scoreAfter: undefined })).toBe('the official record has another score');
    // A verdict about the match as it was described: a candidate changed after its check (teams, date) is refused.
    const moved = { ...goal, date: '2019-09-19', home: { ...goal.home, name: { ...goal.home.name, en: 'Club Other' } } };
    expect(minutoGoal(moved, ok, localizedOf(moved as never))).toEqual({ ok: false, why: 'the candidate changed after its check' });
    expect(minutoGoal({ ...goal, group: 'B' }, ok, localizedOf(goal)).ok).toBe(false);
    // A name of the candidate itself, in any language, is checked again just before publication.
    const spanish = { ...goal, home: { ...goal.home, name: { ...goal.home.name, es: 'Club Kavo (067′)' } } };
    expect(minutoGoal(spanish, { ...ok, goal: spanish }, localizedOf(spanish as never))).toEqual({ ok: false, why: 'the home team name of its candidate is not a plain name' });
  });

  it('matches scorer names as one person only with separate evidence for each part of the name', () => {
    expect(sameScorer('Darro Vesk', 'Vesk Rowan')).toBe(false);
    expect(sameScorer('Vesk Rowan', 'Darro Vesk')).toBe(false);
    expect(sameScorer('Darro Vesk', 'D. Vesk')).toBe(true);
    expect(sameScorer('Darro Vesk', 'VESK')).toBe(true);
    expect(sameScorer('Darro Vesk', 'Vesk, Darro')).toBe(true);
    expect(sameScorer('Darro Vesk', 'Juan Vesk')).toBe(false);
    expect(sameScorer('Darro Vesk', 'J. Vesk')).toBe(false);
    expect(sameScorer('Darro J. Vesk', 'J. Vesk')).toBe(false);
    expect(sameScorer('Darro Kel Vesk', 'Kel Vesk')).toBe(true);
    expect(sameScorer('Darro Vesk', '')).toBe(false);
    // One word on the record must be our surname, not our first name.
    expect(sameScorer('Darro Vesk', 'Darro')).toBe(false);
    expect(sameScorer('Darro Vesk', 'Vesk')).toBe(true);
  });

  it('takes as official only one match\'s own record on the organiser\'s site', () => {
    expect(officialRecord('https://www.uefa.com/uefachampionsleague/match/2000001--club-a-vs-club-b/', 'CL')).toBe(true);
    expect(officialRecord('https://match.uefa.com/v5/matches?matchId=2000001', 'EL')).toBe(true);
    expect(officialRecord('https://www.fifa.com/en/match-centre/match/17/255711/285063/2000001', 'FIWC')).toBe(true);
    expect(officialRecord('https://api.fifa.com/api/v3/live/football/17/255711/285063/2000001', 'CLI')).toBe(true);
    expect(officialRecord('https://digitalhub.fifa.com/m/abc123/original/match-report.pdf', 'KLUB')).toBe(true);
    expect(officialRecord('https://web.archive.org/web/20150101000000/http://www.fifa.com/worldcup/matches/round=1/match=2000001/index.html', 'FIWC')).toBe(true);
    // The organiser's home page, a competition page, a news story, another organiser, or not https.
    expect(officialRecord('https://www.uefa.com/', 'CL')).toBe(false);
    expect(officialRecord('https://www.uefa.com/uefachampionsleague/', 'CL')).toBe(false);
    expect(officialRecord('https://www.uefa.com/uefachampionsleague/news/0290-2000001/', 'CL')).toBe(false);
    expect(officialRecord('https://inside.fifa.com/tournaments/2000001', 'FIWC')).toBe(false);
    expect(officialRecord('https://www.fifa.com/en/match-centre/match/17/255711/285063/2000001', 'CL')).toBe(false);
    expect(officialRecord('http://www.uefa.com/uefachampionsleague/match/2000001/', 'CL')).toBe(false);
    expect(officialRecord('https://uefa.com.evil.example/match/2000001', 'CL')).toBe(false);
    // Not any PDF, and not a page whose only id is some other query value.
    expect(officialRecord('https://www.uefa.com/rules.pdf', 'CL')).toBe(false);
    expect(officialRecord('https://www.uefa.com/annual-report.pdf', 'CL')).toBe(false);
    expect(officialRecord('https://www.uefa.com/matches/rules.pdf', 'CL')).toBe(false);
    // UEFA files a match report by the match's id.
    expect(officialRecord('https://www.uefa.com/newsfiles/UCL/2019/2000001_FR.pdf', 'CL')).toBe(true);
    expect(officialRecord('https://www.uefa.com/uefachampionsleague/matches/?season=20192', 'CL')).toBe(false);
    expect(officialRecord('https://www.copaamerica.com/partido/2000001', 'COPA')).toBe(true);
  });

  it('finds the minute in any script\'s digits, in the stored goal and in what the Localizer adds', () => {
    const goal = inventedGoal(9, 'medium', { minute: { base: 67, added: 0 } });
    for (const name of ['Darro ６７′', 'Darro ٦٧', 'Darro ६७', 'Darro 𝟔𝟕']) {
      expect(minuteLeaks({ ...goal, scorer: { ...goal.scorer, name: { ...goal.scorer.name, tr: name } } } as never)).toEqual(['scorer.name.tr']);
    }
    const leak = localizedOf(goal);
    leak.scorer.ru = 'Дарро ６７′';
    expect(minutoGoal(goal, checkedOf(goal), leak)).toEqual({ ok: false, why: 'the scorer name in ru is not a plain name (a note about a minute)' });
    leak.scorer.ru = 'Дарро ６７';
    expect(minutoGoal(goal, checkedOf(goal), leak)).toEqual({ ok: false, why: 'the scorer name in ru has a number that is not in the name' });
    // A number the name itself has stays ("Club 04" in every language); a new one does not.
    const own = inventedGoal(9, 'medium', { minute: { base: 67, added: 0 } });
    own.home.name = { es: 'Club 04', en: 'Club 04', ka: 'Club 04', tr: 'Club 04' };
    const keeps = localizedOf(own);
    expect(minutoGoal(own, checkedOf(own), keeps).ok).toBe(true);
    keeps.home.de = 'Club 05';
    expect(minutoGoal(own, checkedOf(own), keeps)).toEqual({ ok: false, why: 'the home team name in de has a number that is not in the name' });
  });

  it('refuses names that carry a web address or markup, in the candidates file and in what the Localizer adds', () => {
    expect(nameProblem('Club Kavo')).toBeNull();
    expect(nameProblem('A.C. Kavo')).toBeNull();
    expect(nameProblem('Club Kavo https://example.org/match')).toBe('a web address');
    expect(nameProblem('Club Kavo (www.example.org)')).toBe('a web address');
    expect(nameProblem('Club Kavo example.com')).toBe('a web address');
    expect(nameProblem('Club <b>Kavo</b>')).toBe('markup or a control character');
    expect(nameProblem('Club Kavo example.tv/report')).toBe('a web address');
    expect(nameProblem('Club Kavo example.tv?ref=club')).toBe('a web address');
    expect(nameProblem('Club Kavo EXAMPLE.TV/report')).toBe('a web address');
    expect(nameProblem('Club Kavo EXAMPLE.ORG')).toBe('a web address');
    expect(nameProblem('Club Kavo Example.Org')).toBe('a web address');
    expect(nameProblem('St.Pauli')).toBeNull();
    expect(nameProblem('A.C. Kavo')).toBeNull();
    expect(nameProblem('ST.PAULI')).toBe('a web address');
    // The minute in a photo credit (not a name) still refuses the whole file; so does a wrong key with a leaking name.
    const credit = candidateItem(inventedGoal(16, 'easy', { minute: { base: 67, added: 0 } }));
    credit.goal = { ...credit.goal, image: { src: 'minuto/photos/0123456789abcdef.webp', credit: 'Photo at 67', license: 'CC0' } } as never;
    expect(() => parseCandidates({ game: 'minuto', items: [credit] }, { minFame: 0 })).toThrow(/^item 0: public text names the minute \(image\.credit\)/);
    const wrongKey = candidateItem(inventedGoal(17, 'easy', { minute: { base: 67, added: 0 } }));
    wrongKey.goal = { ...wrongKey.goal, home: { ...wrongKey.goal.home, name: { ...wrongKey.goal.home.name, en: "Club Kavo 67'" } } };
    wrongKey.key = 'other';
    expect(() => parseCandidates({ game: 'minuto', items: [wrongKey] }, { minFame: 0 })).toThrow('item 0: key must be the goal id without hyphens');
    expect(nameProblem('St.Pauli')).toBeNull();
    expect(nameProblem('Club Kavo (067′)')).toBe('a note about a minute');
    expect(nameProblem("Darro 67'")).toBe('a note about a minute');
    expect(nameProblem('Darro, soixante-septième minute')).toBe('a note about a minute');
    expect(nameProblem('Дарро на 67-й минуте')).toBe('a note about a minute');
    expect(nameProblem('Club Minutemen')).toBeNull();
    expect(namesMinuteValue('Club Kavo 067', { base: 67, added: 0 })).toBe(true);
    expect(namesMinuteValue('Club 1904', { base: 4, added: 0 })).toBe(false);
    const goal = inventedGoal(11, 'easy');
    const bad = candidateItem(goal);
    bad.goal = { ...goal, home: { ...goal.home, name: { ...goal.home.name, en: 'Club Kavo https://example.org/x' } } };
    // Left out and counted (one such name never stops a whole load).
    expect(parseCandidates({ game: 'minuto', items: [bad, candidateItem(inventedGoal(12, 'easy'))] }, { minFame: 0 })).toMatchObject({ badNames: 1, belowFloor: 0, rows: [{ key: keyOf(inventedGoal(12, 'easy')) }] });
    const padded = candidateItem(inventedGoal(13, 'easy', { minute: { base: 67, added: 0 } }));
    padded.goal = { ...padded.goal, home: { ...padded.goal.home, name: { ...padded.goal.home.name, es: 'Club Kavo (067)' } } };
    expect(parseCandidates({ game: 'minuto', items: [padded] }, { minFame: 0 }).badNames).toBe(1);
    // The seed's own minute check on a name ("67'") is a left-out name too, never a refused file.
    const noted = candidateItem(inventedGoal(14, 'easy', { minute: { base: 67, added: 0 } }));
    noted.goal = { ...noted.goal, home: { ...noted.goal.home, name: { ...noted.goal.home.name, en: "Club Kavo 67'" } } };
    expect(parseCandidates({ game: 'minuto', items: [noted, candidateItem(inventedGoal(15, 'easy'))] }, { minFame: 0 })).toMatchObject({ badNames: 1, rows: [{ key: keyOf(inventedGoal(15, 'easy')) }] });
    // Left out for its name, but the item's own facts are still checked: one with no official minute refuses the file.
    const unverified = { ...noted, official: undefined };
    expect(() => parseCandidates({ game: 'minuto', items: [unverified] }, { minFame: 0 })).toThrow('item 0: no official minute');
    expect(() => parseCandidates({ game: 'minuto', items: [noted, noted] }, { minFame: 0 })).toThrow('the same goal twice');
    const named = localizedOf(goal);
    named.away.fr = 'Club Lerin (source: example.org)';
    expect(minutoGoal(goal, checkedOf(goal), named)).toEqual({ ok: false, why: 'the away team name in fr is not a plain name (a web address)' });
    // The seed's own check also sees through other digits for the stored text.
    expect('reason' in checkGoal({ ...goal, image: null, home: { ...goal.home, name: { ...goal.home.name, ka: `Club ${String.fromCharCode(0xff10 + Math.floor(goal.minute.base / 10))}${String.fromCharCode(0xff10 + (goal.minute.base % 10))}` } } })).toBe(goal.minute.base >= 10 && goal.minute.added === 0);
  });

  it('reports a block by clashes (enough goals, no day) with the goals that clash, and decides nothing itself', () => {
    // 4 easy, 4 medium and 2 hard ready; the newest hard goal shares its scorer with a medium goal. No day.
    const goals = [...mix({ easy: 4, medium: 3, hard: 1 }, 600), inventedGoal(610, 'medium', { scorer: 620 }), inventedGoal(620, 'hard')];
    const block = clashBlock(usable(goals) as never, false)!;
    expect(block.map((b) => [b.goal.tier, b.clashesWith])).toEqual([['medium', [9]], ['hard', [8]]]);
    // A day exists, or too few goals: not blocked.
    expect(clashBlock(usable(mix({ easy: 4, medium: 4, hard: 2 })) as never, false)).toBeNull();
    expect(clashBlock(usable(goals.slice(0, 9)) as never, false)).toBeNull();
  });

  it('counts the open-round limit over goals being made, so ready goals never block what a day still needs', () => {
    // Easy had run out: 32 medium and 8 hard are ready (none being made), then four easy candidates are loaded.
    const want = minutoOrder(5, { easy: 0, medium: 32, hard: 8 }, { easy: 4, medium: 100, hard: 50 }, 40, 0);
    expect(want.easy).toBe(4);
    // Being made counts: with 40 being made, nothing is ordered.
    expect(minutoOrder(5, { easy: 0, medium: 32, hard: 8 }, { easy: 4, medium: 100, hard: 50 }, 40, 40)).toEqual({ easy: 0, medium: 0, hard: 0 });
  });

  it('answers "is there any day?" without the preference scan (the CMS status asks it on every poll)', () => {
    // 40 goals, 38 of one competition and 2 of another: no day meets the preference, so the full search scans every pair.
    const goals = [
      ...Array.from({ length: 13 }, (_, i) => inventedGoal(700 + i, 'easy', { comp: 'CL' })),
      ...Array.from({ length: 13 }, (_, i) => inventedGoal(720 + i, 'medium', { comp: 'CL' })),
      ...Array.from({ length: 12 }, (_, i) => inventedGoal(740 + i, 'hard', { comp: 'CL' })),
      inventedGoal(760, 'hard', { comp: 'EURO' }), inventedGoal(761, 'hard', { comp: 'EURO' }),
    ];
    const t0 = Date.now();
    const any = findMinutoDay(usable(goals) as never, false, { anyDay: true });
    const quick = Date.now() - t0;
    expect(any.picks).toHaveLength(10);
    expect(quick).toBeLessThan(100);
    expect(findMinutoDay(usable(goals) as never, false).picks).toHaveLength(10);
  });

  it('decides over every ready goal (no cut-off), fast at 80 and 120 goals; only the preference scan is bounded', () => {
    let n = 0;
    const g = (tier: Tier, over: Parameters<typeof inventedGoal>[2] = {}) => inventedGoal(1200 + n++, tier, over);
    // Codex's case at 80 goals: medium goals all but two from two scorers, the last two from one match. No day; at once.
    const stuck = [...Array.from({ length: 30 }, () => g('easy')), ...Array.from({ length: 28 }, (_, k) => g('medium', { scorer: 5000 + (k % 2) })),
      g('medium', { match: 6000 }), g('medium', { match: 6000 }), ...Array.from({ length: 20 }, () => g('hard'))];
    for (const substitute of [false, true]) {
      const t0 = Date.now();
      expect(findMinutoDay(usable(stuck) as never, substitute).picks).toBeNull();
      expect(Date.now() - t0).toBeLessThan(200);
    }
    // final8 #1: 15 easy goals, the oldest 14 by three scorers; the 15th brings a fourth scorer and shares a match with the
    // first. A day exists (with the 15th and another goal of the first one's scorer): not blocked, nothing to release.
    const easy = [g('easy', { scorer: 7001, match: 7100 }), ...Array.from({ length: 13 }, (_, k) => g('easy', { scorer: 7001 + (k % 3) })), g('easy', { scorer: 7004, match: 7100 })];
    const four = [...easy, ...Array.from({ length: 4 }, () => g('medium')), g('hard'), g('hard')];
    expect(clashBlock(usable(four) as never, false)).toBeNull();
    expect(findMinutoDay(usable(four) as never, false).picks!.some((p) => p.goal.id === easy[14]!.id)).toBe(true);
    // final8 #2: 16 easy, the oldest 14 by three scorers, the 15th and 16th by two other scorers: no medium goal takes an
    // easy place (a day with four easy goals exists), and a second day can still be built after it.
    const easy16 = [...Array.from({ length: 14 }, (_, k) => g('easy', { scorer: 7201 + (k % 3) })), g('easy', { scorer: 7210 }), g('easy', { scorer: 7211 })];
    const two = [...easy16, ...Array.from({ length: 8 }, () => g('medium')), ...Array.from({ length: 4 }, () => g('hard'))];
    const first = findMinutoDay(usable(two) as never, true);
    expect(first.substituted).toBe(0);
    const rest = two.filter((x) => !first.picks!.some((p) => p.goal.id === x.id));
    const second = findMinutoDay(usable(rest) as never, true);
    expect(second.picks).toHaveLength(10);
    expect(second.substituted).toBe(0);
    // The preference scan is bounded (PREFERENCE_PAIRS pairs after the first day): 80 and 120 ready goals, two
    // competitions, no day within the preference, so the scan runs to its bound. Well under the 15 s idle limit.
    expect(PREFERENCE_PAIRS).toBe(20_000);
    for (const total of [80, 120]) {
      const e = Math.floor(total * 0.35);
      const m = Math.floor(total * 0.4);
      const pref = [...Array.from({ length: e }, () => g('easy', { comp: 'CL' })), ...Array.from({ length: m }, () => g('medium', { comp: 'CL' })),
        ...Array.from({ length: total - e - m - 2 }, () => g('hard', { comp: 'CL' })), g('hard', { comp: 'EURO' }), g('hard', { comp: 'EURO' })];
      const t1 = Date.now();
      expect(findMinutoDay(usable(pref) as never, true).picks).toHaveLength(10);
      expect(Date.now() - t1).toBeLessThan(3000);
    }
  });

  it('decides Codex\'s crafted worst cases in under a second (failed easy/medium work is not repeated per hard pair)', () => {
    let n = 0;
    const g = (tier: Tier, over: Parameters<typeof inventedGoal>[2] = {}) => inventedGoal(3000 + n++, tier, over);
    // Easy and medium each by three scorers of their own (every goal its own match), plus two special easy goals (scorer
    // A in match X, B in Y) and two special medium goals (A in Y, B in X): four easy and four medium need one special
    // goal of each, and every such pair clashes. Hard goals are independent.
    const special = { A: 9501, B: 9502, X: 9601, Y: 9602 };
    const crafted = (easyN: number, mediumN: number, hardN: number) => [
      ...Array.from({ length: easyN - 2 }, (_, k) => g('easy', { scorer: 9510 + (k % 3) })),
      g('easy', { scorer: special.A, match: special.X }), g('easy', { scorer: special.B, match: special.Y }),
      ...Array.from({ length: mediumN - 2 }, (_, k) => g('medium', { scorer: 9520 + (k % 3) })),
      g('medium', { scorer: special.A, match: special.Y }), g('medium', { scorer: special.B, match: special.X }),
      ...Array.from({ length: hardN }, () => g('hard')),
    ];
    // 120 goals (48/48/24), substitution on: a day exists with one medium goal in an easy place.
    const big = crafted(48, 48, 24);
    const t0 = Date.now();
    const found = findMinutoDay(usable(big) as never, true);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(found.picks).toHaveLength(10);
    expect(found.substituted).toBe(1);
    // 40/40/40, substitution off: no day; proved (and the existence-only question too) in under a second.
    const none = crafted(40, 40, 40);
    for (const anyDay of [true, false]) {
      const t1 = Date.now();
      expect(findMinutoDay(usable(none) as never, false, { anyDay }).picks).toBeNull();
      expect(Date.now() - t1).toBeLessThan(1000);
    }
    // Past the deadline with no day found, the answer is "undecided", never a guess.
    expect(findMinutoDay(usable(none) as never, false, { anyDay: true, deadlineMs: -1 })).toMatchObject({ picks: null, undecided: true });
    expect(findMinutoDay(usable(mix({ easy: 4, medium: 4, hard: 2 })) as never, false, { anyDay: true }).picks).toHaveLength(10);
  });

  it('never searches past its 2 s deadline: queues built to be slow end "undecided" (or with a day), well under 2.5 s', () => {
    expect(SEARCH_DEADLINE_MS).toBe(2000);
    let n = 0;
    const g = (tier: Tier, over: Parameters<typeof inventedGoal>[2] = {}) => inventedGoal(8000 + n++, tier, over);
    const check = (goals: Array<ReturnType<typeof inventedGoal>>, substitute: boolean, anyDay = false) => {
      const t0 = Date.now();
      const r = findMinutoDay(usable(goals) as never, substitute, { anyDay });
      expect(Date.now() - t0).toBeLessThan(2500);
      // A day found is a whole day; otherwise it is "no day" or "undecided" (never a broken day).
      if (r.picks) expect(r.picks).toHaveLength(10);
      return r;
    };
    // Codex final10 #2: crossed special goals; each hard goal shares its match with a different ordinary medium goal
    // (48/48/24, substitution on), and the same with 38 hard goals on ordinary medium matches and 2 on easy ones (40/40/40).
    const cross = (easyN: number, mediumN: number, hardOnMedium: number, hardOnEasy: number) => {
      const easy = [...Array.from({ length: easyN - 2 }, (_, k) => g('easy', { scorer: 9710 + (k % 3), match: 20000 + k })),
        g('easy', { scorer: 9701, match: 9601 }), g('easy', { scorer: 9702, match: 9602 })];
      const medium = [...Array.from({ length: mediumN - 2 }, (_, k) => g('medium', { scorer: 9720 + (k % 3), match: 21000 + k })),
        g('medium', { scorer: 9701, match: 9602 }), g('medium', { scorer: 9702, match: 9601 })];
      const hard = [...Array.from({ length: hardOnMedium }, (_, k) => g('hard', { scorer: 9800 + k, match: 21000 + k })),
        ...Array.from({ length: hardOnEasy }, (_, k) => g('hard', { scorer: 9900 + k, match: 20000 + k }))];
      return [...easy, ...medium, ...hard];
    };
    // This one can make a day (one substitution: three ordinary easy, three ordinary medium and both special medium
    // goals, two hard goals off the medium matches chosen): a day or "undecided", never a "no day".
    const crossed = check(cross(48, 48, 24, 0), true);
    expect(crossed.picks !== null || crossed.undecided === true).toBe(true);
    if (crossed.picks) expect(crossed.substituted).toBe(1);
    check(cross(40, 40, 38, 2), false);
    check(cross(40, 40, 38, 2), false, true);
    // Codex final10 #3 (192 goals, the status's existence question): easy diagonal S1/M1..S4/M4 plus 59 goals cycling
    // S1/M2, S2/M3, S3/M4; medium 61 ordinary goals plus S1/new match and new scorer/M1; hard on the ordinary medium
    // matches, plus five independent.
    const S = [9601, 9602, 9603, 9604];
    const M = [9611, 9612, 9613, 9614];
    const easy192 = [...S.map((sc, i) => g('easy', { scorer: sc, match: M[i] })),
      ...Array.from({ length: 59 }, (_, k) => g('easy', { scorer: S[k % 3], match: M[(k % 3) + 1] }))];
    const medium192 = [...Array.from({ length: 61 }, (_, k) => g('medium', { scorer: 9620 + (k % 3), match: 22000 + k })),
      g('medium', { scorer: S[0], match: 9690 }), g('medium', { scorer: 9691, match: M[0] })];
    const hard192 = [...Array.from({ length: 61 }, (_, k) => g('hard', { scorer: 9630 + k, match: 22000 + k })), ...Array.from({ length: 5 }, () => g('hard'))];
    check([...easy192, ...medium192, ...hard192], false, true);
  });
});

describe('finished rounds that wait for a word', () => {
  const NOTE = 'could not be stored: facts[2].ru is not a word of the language: "x"';
  it('are no supply, but only two days\u2019 worth of them is ordered again', () => {
    const perDay = { easy: 4, medium: 4, hard: 2 };
    expect(withoutHeld({ easy: 9, medium: 5, hard: 1 }, { easy: 3, medium: 0, hard: 1 }, perDay)).toEqual({ easy: 6, medium: 5, hard: 0 });
    // A check of words that stops everything must not make the agents write for ever.
    expect(withoutHeld({ easy: 40, medium: 30, hard: 20 }, { easy: 40, medium: 30, hard: 20 }, perDay)).toEqual({ easy: 32, medium: 22, hard: 16 });
  });
  it('are told by the game\u2019s own look at them now, not by an old note', () => {
    expect(heldForWord(NOTE, () => ({ ok: false, why: NOTE }))).toBe(true);
    expect(heldForWord(NOTE, () => ({ ok: true }))).toBe(false);
    expect(heldForWord(NOTE, () => ({ ok: false, why: 'the name is missing in a language' }))).toBe(false);
    expect(heldForWord(NOTE, () => { throw new Error('unreadable'); })).toBe(false);
    expect(heldForWord(null, () => { throw new Error('not even looked at'); })).toBe(false);
  });
});
