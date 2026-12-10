import { describe, expect, it } from 'vitest';
import { buildUniverse, type UniversePlayer } from '../../src/modules/footballers/footballers.universe.js';
import * as rules from '../../src/modules/sky-shot/sky-shot.rules.js';
import { pickPrompts, tierMembers, DAY_SLOTS, type PoolPrompt } from '../../src/modules/sky-shot/sky-shot.seed.js';
import { streakOf } from '../../src/modules/sky-shot/sky-shot.streak.js';
import { ANSWER_GRACE_MS } from '../../src/modules/wordgame-daily/wordgame-daily.shared.js';

// Invented footballers and clubs only: the repository is public.
const P = (pid: string, name: string, fame: number): UniversePlayer => ({ pid, name, game: name.split(' ').pop()!, fame, aliases: [] });
const universe = buildUniverse('rel-1', [
  P('p-bako', 'Bako', 95), P('p-orlen', 'Tarin Orlen', 80), P('p-nurak', 'Nurak', 60), P('p-kosel', 'Emir Kosel', 40), P('p-lumar', 'Lumar', 20),
  P('p-ravin', 'Dago Ravin', 10), P('p-nesto', 'Nesto', 5), P('p-outsider', 'Vel Outsider', 50),
]);
// Best known first, with the tier of each: Bako is the obvious answer, Ravin and Nesto the rarest.
const accepted = ['p-bako', 'p-orlen', 'p-nurak', 'p-kosel', 'p-lumar', 'p-ravin', 'p-nesto'];
const prompt = (n: number): rules.SkyShotPrompt => ({ id: `club|north-${n}`, family: 'club', label: { en: `North ${n}`, ka: `ჩრდილოეთი ${n}` }, accepted, tiers: '0123344' });
const prompts = Array.from({ length: rules.KICKS_PER_DAY }, (_, n) => prompt(n));
const view = (s: rules.RunState) => rules.publicState(s, '2026-12-10', prompts, universe, 5_000, { ranked: true, disclose: false });
const open = () => rules.next(rules.newState(), 1_000);

describe('sky shot rules', () => {
  it('shows no prompt until the first kick is opened, then starts its clock', () => {
    expect(view(rules.newState()).prompt).toBeNull();
    const s = open();
    expect(s).toMatchObject({ r: 0, open: true, dl: 1_000 + rules.KICK_MS });
    expect(view(s).prompt).toEqual({ family: 'club', label: { en: 'North 0', ka: 'ჩრდილოეთი 0' } });
    expect(() => rules.next(s, 2_000)).toThrow(/kick_open/);
  });

  it('scores an answer by its rarity tier', () => {
    const obvious = rules.answer(open(), prompts[0], universe, 'Bako', 3_000);
    expect(obvious.result).toBe('ok');
    expect(obvious.state.res).toEqual([{ pid: 'p-bako', tier: 0, pts: 10, left: (rules.KICK_MS - 2_000) / 100 }]);
    const rare = rules.answer(open(), prompts[0], universe, 'nesto', 3_000);
    expect(rare.state.res[0]).toMatchObject({ pid: 'p-nesto', tier: 4, pts: 100 });
    expect(rules.score(rare.state)).toBe(100);
    expect(() => rules.answer(rare.state, prompts[0], universe, 'Bako', 3_100)).toThrow(/kick_closed/);
  });

  it('a wrong answer blocks for a moment and the kick stays open', () => {
    const wrong = rules.answer(open(), prompts[0], universe, 'Outsider', 3_000);
    expect(wrong.result).toBe('wrong');
    expect(wrong.state).toMatchObject({ open: true, att: 1, lock: 3_000 + rules.WRONG_LOCK_MS, last: { kind: 'wrong', text: 'Outsider' } });
    expect(rules.answer(wrong.state, prompts[0], universe, 'Bako', 3_500).result).toBe('locked');
    expect(rules.answer(wrong.state, prompts[0], universe, 'Bako', 4_000).result).toBe('ok');
  });

  it('a footballer scores once per run', () => {
    const first = rules.answer(open(), prompts[0], universe, 'Nesto', 2_000).state;
    const second = rules.next(first, 10_000);
    const again = rules.answer(second, prompts[1], universe, 'Nesto', 11_000);
    expect(again.result).toBe('used');
    expect(again.state).toMatchObject({ open: true, last: { kind: 'used' } });
    expect(rules.answer(again.state, prompts[1], universe, 'Ravin', 13_000).result).toBe('ok');
  });

  it('a clock that runs out is a kick worth nothing', () => {
    const s = open();
    expect(rules.project(s, s.dl! + ANSWER_GRACE_MS)).toBe(s);
    const late = rules.project(s, s.dl! + ANSWER_GRACE_MS + 1);
    expect(late).toMatchObject({ open: false, end: 'time', res: [{ pid: null, tier: null, pts: 0, left: 0 }] });
    expect(rules.settledAt(s, late)).toBe(s.dl! + ANSWER_GRACE_MS);
  });

  it('finishes after seven kicks with the sum of their points, at most the maximum', () => {
    let s = rules.newState();
    const answers = ['Nesto', 'Ravin', 'Lumar', 'Kosel', 'Nurak', 'Orlen', 'Bako'];
    answers.forEach((text, i) => {
      s = rules.next(s, i * 30_000);
      s = rules.answer(s, prompts[i], universe, text, i * 30_000 + 5_000).state;
    });
    expect(s.done).toBe(true);
    expect(rules.score(s)).toBe(100 + 100 + 85 + 85 + 60 + 30 + 10);
    expect(rules.speed(s)).toBe(answers.length * 200);
    expect(rules.MAX_SCORE).toBe(700);
    expect(() => rules.next(s, 999_999)).toThrow(/run_done/);
  });

  it('never shows answers of a prompt that is still open, and shows a few once it is settled', () => {
    const playing = view(open());
    expect(playing.results).toEqual([]);
    expect(playing.settled).toBeNull();
    expect(JSON.stringify(playing)).not.toMatch(/Bako|Nesto|Ravin/);
    const settled = view(rules.answer(open(), prompts[0], universe, 'Kosel', 3_000).state);
    expect(settled.settled).toMatchObject({ found: 'Emir Kosel', tier: 3, points: 85, total: 7, obvious: 'Bako', rarest: ['Dago Ravin', 'Nesto'], reason: 'found' });
    // The next prompt stays hidden until it is opened.
    expect(settled.prompt).toEqual({ family: 'club', label: { en: 'North 0', ka: 'ჩრდილოეთი 0' } });
  });

  it('does not repeat the found footballer as the obvious or a rarest one', () => {
    const obvious = view(rules.answer(open(), prompts[0], universe, 'Bako', 3_000).state);
    expect(obvious.settled?.obvious).toBeNull();
    const rare = view(rules.answer(open(), prompts[0], universe, 'Ravin', 3_000).state);
    expect(rare.settled?.rarest).toEqual(['Nesto']);
  });

  it('rejects a pack whose tiers do not line up with its footballers', () => {
    const pack = { release: 'rel-1', prompts: prompts.map((p) => ({ ...p, accepted: Array.from({ length: 20 }, (_, i) => `p-${i}`), tiers: '0'.repeat(20) })) };
    expect(rules.skyShotPackSchema.safeParse(pack).success).toBe(true);
    expect(rules.skyShotPackSchema.safeParse({ ...pack, prompts: pack.prompts.map((p) => ({ ...p, tiers: '0'.repeat(19) })) }).success).toBe(false);
    expect(rules.skyShotPackSchema.safeParse({ ...pack, prompts: pack.prompts.slice(1) }).success).toBe(false);
  });
});

describe('sky shot day building', () => {
  it('tiers a fact set by place, best known first, and never calls a star rare', () => {
    const members = Array.from({ length: 100 }, (_, i) => ({ pid: `p-${String(i).padStart(3, '0')}`, fame: 100 - i }));
    const { accepted: order, tiers } = tierMembers([...members].reverse());
    expect(order[0]).toBe('p-000');
    expect(tiers.length).toBe(100);
    expect([...tiers].map(Number)).toEqual([...tiers].map(Number).sort((a, b) => a - b));
    expect(tiers.slice(0, 5)).toBe('00000');
    expect(tiers[99]).toBe('4');
    // A star far down a large set is still never a rare answer.
    const deep = tierMembers([...Array.from({ length: 60 }, (_, i) => ({ pid: `a-${String(i).padStart(2, '0')}`, fame: 100 })), ...Array.from({ length: 40 }, (_, i) => ({ pid: `b-${i}`, fame: 95 - i }))]);
    expect(deep.tiers.slice(0, 60)).toBe('0'.repeat(60));
    expect(deep.tiers[60]).toBe('1');
    // Equally famous footballers share a tier.
    const tied = tierMembers(Array.from({ length: 40 }, (_, i) => ({ pid: `s-${i}`, fame: 20 })));
    expect(tied.tiers).toBe('0'.repeat(40));
  });

  it('picks one prompt per slot, deterministically, and the least recently used first', () => {
    const families = ['club', 'country', 'manager', 'teammate', 'trophy_award', 'league', 'wildcard'] as const;
    const pool: PoolPrompt[] = families.flatMap((family) => Array.from({ length: 8 }, (_, i) => ({ id: `${family}|${i}`, family })));
    const a = pickPrompts('2026-12-10', 1, pool, new Map());
    const b = pickPrompts('2026-12-10', 1, pool, new Map());
    expect(a).toEqual(b);
    expect(a).toHaveLength(DAY_SLOTS.length);
    expect(new Set(a.map((p) => p.id)).size).toBe(a.length);
    a.forEach((p, slot) => expect(DAY_SLOTS[slot]).toContain(p.family));
    const used = new Map<string, string>();
    const days = [1, 2, 3, 4].map((n) => pickPrompts(`2026-12-1${n}`, n, pool, used));
    // Eight clubs cover four days (the last slot takes one on alternate days): nothing repeats.
    const all = days.flat().map((p) => p.id);
    expect(new Set(all).size).toBe(all.length);
  });

  it('fails loudly when a slot has no prompt', () => {
    expect(() => pickPrompts('2026-12-10', 1, [{ id: 'club|0', family: 'club' }], new Map())).toThrow(/no prompt left for kick 2/);
  });
});

describe('sky shot streak', () => {
  it('counts back from today, or from yesterday when today is not played yet', () => {
    expect(streakOf(['2026-12-10', '2026-12-09', '2026-12-08'], '2026-12-10')).toEqual({ current: 3, best: 3, playedToday: true });
    expect(streakOf(['2026-12-09', '2026-12-08'], '2026-12-10')).toEqual({ current: 2, best: 2, playedToday: false });
  });

  it('a missed day ends it, and the best one is remembered', () => {
    expect(streakOf(['2026-12-08', '2026-12-07', '2026-12-06', '2026-12-04'], '2026-12-10')).toEqual({ current: 0, best: 3, playedToday: false });
    expect(streakOf([], '2026-12-10')).toEqual({ current: 0, best: 0, playedToday: false });
  });
});
