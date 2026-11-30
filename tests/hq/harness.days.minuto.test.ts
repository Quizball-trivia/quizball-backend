import { describe, expect, it } from 'vitest';
import '../setup.js';
import { candidateItem, checkedOf, inventedGoal, keyOf, localizedOf, type Tier } from './minuto-hq.fixtures.js';

const { minutoGoal, pickMinutoDay, searchMinutoDay, daysNeed, capToRoom, poolShort, possibleDays, parseCandidates, goalLine, withSubstitutes, MINUTO_PATTERN, MINUTO_PER_DAY, MINUTO_POOL_MIN } = await import('../../src/modules/harness/harness.days.minuto.js');
const { roundsToOrder } = await import('../../src/modules/harness/harness.days.js');
const { parseDayFile } = await import('../../src/modules/minuto/minuto.seed.js');
const { dayNumber } = await import('../../src/modules/minuto/minuto.days.js');

type Candidate = Parameters<typeof pickMinutoDay>[0] extends ReadonlyMap<string, readonly (infer C)[]> ? C : never;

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
  it('builds days of four easy, four medium and two hard goals, easy first', () => {
    expect(MINUTO_PATTERN).toEqual(['easy', 'easy', 'easy', 'easy', 'medium', 'medium', 'medium', 'medium', 'hard', 'hard']);
    expect(MINUTO_PER_DAY).toEqual({ easy: 4, medium: 4, hard: 2 });
    // 41 duel deals of 3 easy, 4 medium, 3 hard: one fresh deal after a pair's last 40 matches.
    expect(MINUTO_POOL_MIN).toEqual({ easy: 123, medium: 164, hard: 123 });
  });

  it('takes the goal and its minute from the candidate, and only the added names from the round', () => {
    const goal = inventedGoal(3, 'easy');
    const made = minutoGoal(goal, checkedOf(goal), localizedOf(goal));
    if (!made.ok) throw new Error(made.why);
    expect(made.goal.minute).toEqual(goal.minute);
    expect(made.goal.scorer.name).toMatchObject({ en: goal.scorer.name.en, ka: goal.scorer.name.ka, ru: `${goal.scorer.name.en} ru`, el: `${goal.scorer.name.en} el` });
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
    expect(!made.ok && made.why).toMatch(/^the game's checks refused it: public text names the minute \(home\.name\.ru\)$/);
  });

  it('picks ten goals in the day\'s order, oldest first, and a stored day passes the game\'s own checks', () => {
    const goals = mix({ easy: 6, medium: 5, hard: 3 });
    const picks = pickMinutoDay(usable(goals));
    expect(picks?.map((p) => p.goal.tier)).toEqual([...MINUTO_PATTERN]);
    expect(picks?.map((p) => p.age)).toEqual([0, 1, 2, 3, 6, 7, 8, 9, 11, 12]);
    const day = '2027-01-05';
    const parsed = parseDayFile(day, { day, number: dayNumber(day), goals: picks!.map((p) => p.goal) });
    expect(parsed.goals).toHaveLength(10);
  });

  it('never puts two goals of one match, or two by one scorer, in a day; a competition gives way only when it must', () => {
    const sameMatch = [inventedGoal(0, 'easy'), inventedGoal(1, 'easy', { match: 0 }), ...mix({ easy: 4, medium: 4, hard: 2 }, 10)];
    const picks = pickMinutoDay(usable(sameMatch))!;
    expect(picks.filter((p) => p.goal.date === sameMatch[0]!.date && p.goal.home.name.en === sameMatch[0]!.home.name.en)).toHaveLength(1);
    const sameScorer = [inventedGoal(0, 'easy'), inventedGoal(1, 'easy', { scorer: 0 }), ...mix({ easy: 3, medium: 4, hard: 2 }, 10)];
    expect(pickMinutoDay(usable(sameScorer))!.map((p) => p.age).filter((age) => age < 2)).toEqual([0]);
    // One easy goal short once the clash is taken out: no day.
    expect(pickMinutoDay(usable([inventedGoal(0, 'easy'), inventedGoal(1, 'easy', { scorer: 0 }), ...mix({ easy: 2, medium: 4, hard: 2 }, 10)]))).toBeNull();
    // Ten goals of one competition: five at most by preference, all ten when nothing else is there.
    const oneComp = mix({ easy: 4, medium: 4, hard: 2 }).map((g, i) => ({ ...inventedGoal(i, g.tier as Tier, { comp: 'CL' }) }));
    expect(pickMinutoDay(usable(oneComp))).toBeNull();
    expect(pickMinutoDay(usable(oneComp), MINUTO_PATTERN, 10)).toHaveLength(10);
    // With other competitions waiting, the preference holds.
    const mixed = [...oneComp, ...mix({ easy: 4, medium: 4, hard: 2 }, 100)];
    expect(pickMinutoDay(usable(mixed))!.filter((p) => p.goal.comp === 'CL').length).toBeLessThanOrEqual(5);
  });

  it('finds a day when one exists, without spending its steps on orderings of the same goals', () => {
    // Six easy, twelve medium, two hard; the two hard goals are by the scorers of the two oldest easy goals.
    const goals = [
      ...Array.from({ length: 6 }, (_, i) => inventedGoal(i, 'easy')),
      ...Array.from({ length: 12 }, (_, i) => inventedGoal(20 + i, 'medium')),
      inventedGoal(40, 'hard', { scorer: 0 }), inventedGoal(41, 'hard', { scorer: 1 }),
    ];
    const found = searchMinutoDay(usable(goals));
    expect(found.exhausted).toBe(false);
    expect(found.picks!.map((p) => p.goal.tier)).toEqual([...MINUTO_PATTERN]);
    expect(found.picks!.slice(0, 4).map((p) => p.age)).toEqual([2, 3, 4, 5]);
    // No day at all is a plain "no", not a stopped search.
    expect(searchMinutoDay(usable(goals.slice(0, 17)))).toEqual({ picks: null, exhausted: false });
  });

  it('never orders past the open-round limit, however the shares round', () => {
    // Three days missing, no easy goals left, the pool one medium short, room for 40.
    const need = daysNeed(3, 0);
    const extra = { easy: 0, medium: 1, hard: 0 };
    const first = capToRoom(roundsToOrder(1, { easy: 0, medium: 0, hard: 0 }, 40, need, extra), 40);
    expect(first).toEqual({ easy: 0, medium: 25, hard: 5 });
    const second = roundsToOrder(1, first, 40, need, extra);
    // Rounded up on their own, the shares would take 41 places.
    expect(second.medium + second.hard + 30).toBeGreaterThan(40);
    const capped = capToRoom(second, 40 - 30);
    expect(capped.easy + capped.medium + capped.hard).toBe(10);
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
    expect(pickMinutoDay(usable(goals))).toBeNull();
    const picks = pickMinutoDay(withSubstitutes(usable(goals), true))!;
    expect(picks.map((p) => p.goal.tier)).toEqual(['easy', 'easy', 'medium', 'medium', 'medium', 'medium', 'medium', 'medium', 'hard', 'hard']);
    expect(new Set(picks.map((p) => p.row.id)).size).toBe(10);
    // The two easy goals come first in the easy places; medium goals take the other two.
    expect(picks.slice(0, 2).map((p) => p.age)).toEqual([0, 1]);
    expect(picks.slice(2, 4).every((p) => p.goal.tier === 'medium')).toBe(true);
    // Without the switch nothing changes.
    expect(withSubstitutes(usable(goals), false).get('easy')).toHaveLength(2);
    // Too few medium goals for both their own places and the easy ones: no day.
    expect(pickMinutoDay(withSubstitutes(usable(mix({ easy: 1, medium: 6, hard: 2 })), true))).toBeNull();
    expect(possibleDays({ easy: 0, medium: 0, hard: 0 }, { easy: 2, medium: 30, hard: 10 }, MINUTO_PER_DAY, true)).toBe(4);
    expect(possibleDays({ easy: 0, medium: 0, hard: 0 }, { easy: 2, medium: 30, hard: 10 })).toBe(0);
    expect(possibleDays({ easy: 0, medium: 0, hard: 0 }, { easy: 40, medium: 9, hard: 10 }, MINUTO_PER_DAY, true)).toBe(2);
  });

  it('works out what the duel pool lacks and how many days the goals can still make', () => {
    expect(poolShort({ easy: 150, medium: 100, hard: 0 }, { easy: 123, medium: 164, hard: 123 })).toEqual({ easy: 0, medium: 64, hard: 123 });
    expect(poolShort({}, {})).toEqual({ easy: 0, medium: 0, hard: 0 });
    expect(possibleDays({ easy: 3, medium: 0, hard: 0 }, { easy: 81, medium: 227, hard: 248 })).toBe(21);
    expect(possibleDays({ easy: 0, medium: 9, hard: 9 }, { easy: 0, medium: 100, hard: 100 })).toBe(0);
  });

  it('orders for the duel pool too, and gives each difficulty room by what is wanted of it', () => {
    const none = { easy: 0, medium: 0, hard: 0 };
    // Days only: the same as before (the mix of a day decides the shares).
    expect(roundsToOrder(9, none, 40, MINUTO_PER_DAY)).toEqual({ easy: 12, medium: 12, hard: 6 });
    expect(roundsToOrder(5, none, 60)).toEqual(roundsToOrder(5, none, 60, { easy: 3, medium: 4, hard: 3 }, none));
    // No day missing, the pool short of hard goals: hard ones are ordered, with the room to match.
    expect(roundsToOrder(0, none, 40, MINUTO_PER_DAY, { easy: 0, medium: 0, hard: 39 })).toEqual({ easy: 0, medium: 0, hard: 30 });
    expect(roundsToOrder(0, none, 40, MINUTO_PER_DAY, none)).toEqual(none);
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
});
