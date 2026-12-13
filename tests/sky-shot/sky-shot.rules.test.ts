import { describe, expect, it } from 'vitest';
import { judge, type JudgementStore, type StoredJudgement } from '../../src/modules/sky-shot/sky-shot.judge.js';
import { buildMatcher } from '../../src/modules/sky-shot/sky-shot.match.js';
import { mergeAnswer, problemsOf, slugOf, type QuestionContent } from '../../src/modules/sky-shot/sky-shot.questions.js';
import * as rules from '../../src/modules/sky-shot/sky-shot.rules.js';
import { planDays, promptOf } from '../../src/modules/sky-shot/sky-shot.seed.js';
import { streakOf } from '../../src/modules/sky-shot/sky-shot.streak.js';
import { ANSWER_GRACE_MS } from '../../src/modules/wordgame-daily/wordgame-daily.shared.js';

// Invented clubs and footballers only: the repository is public.
const A = (id: string, en: string, tier: number, extra: Partial<rules.SkyShotAnswer> = {}): rules.SkyShotAnswer => ({ id, name: { en }, alt: [], tier, ...extra });
const clubs = [
  A('north', 'Northfield United', 0, { name: { en: 'Northfield United', ka: 'ნორთფილდი' }, alt: ['Northfield'] }),
  A('varen', 'Varen City', 1), A('ostra', 'Ostra', 2), A('kelm', 'Kelm Rovers', 3), A('dunmar', 'Dunmar Athletic', 4), A('sollen', 'Sollen', 4),
];
const prompt = (n: number, open = false): rules.SkyShotPrompt => ({ id: `clubs-${n}`, kind: 'club', question: { en: `Name clubs of league ${n}`, ka: `ლიგა ${n}` }, rule: 'Any club of the league.', open, answers: clubs });
const prompts = Array.from({ length: rules.KICKS_PER_DAY }, (_, n) => prompt(n));
const matcher = buildMatcher(clubs, false);
const view = (s: rules.RunState) => rules.publicState(s, '2026-12-13', prompts, 5_000, { ranked: true, disclose: false });
const open = (locale?: string) => rules.next(rules.newState(locale ? { locale } : undefined), 1_000);

describe('sky shot matching', () => {
  it('reads an answer in any stored spelling, whatever its spaces, case and marks', () => {
    expect(matcher.find('northfield united')).toBe(0);
    expect(matcher.find('NORTHFIELD-UNITED')).toBe(0);
    expect(matcher.find('Northfield')).toBe(0);
    expect(matcher.find('ნორთფილდი')).toBe(0);
    expect(matcher.find('varencity')).toBe(1);
    expect(matcher.find('Unknown Town')).toBeNull();
  });

  it('forgives a typo in a long answer and none in a short one', () => {
    expect(matcher.find('Dunmar Athletik')).toBe(4);
    expect(matcher.find('Ostro')).toBe(2);
    expect(matcher.find('Kelm')).toBeNull();
    expect(buildMatcher([A('a', 'Oslo', 0), A('b', 'Osla', 1)], false).find('Osle')).toBeNull();
  });

  it('a person answers to a surname; a shared surname credits the best known', () => {
    const people = buildMatcher([A('p1', 'Tarin Orlen', 3), A('p2', 'Dago Orlen', 1), A('p3', 'Emir Kosel', 2)], true);
    expect(people.find('Kosel')).toBe(2);
    expect(people.find('orlen')).toBe(1);
    expect(people.find('Tarin Orlen')).toBe(0);
    expect(buildMatcher(clubs, false).find('United')).toBeNull();
  });
});

describe('sky shot rules', () => {
  it('shows no question until the first kick is opened, then starts its clock', () => {
    expect(view(rules.newState()).prompt).toBeNull();
    const s = open();
    expect(s).toMatchObject({ r: 0, open: true, dl: 1_000 + rules.KICK_MS });
    expect(view(s).prompt).toEqual({ kind: 'club', question: { en: 'Name clubs of league 0', ka: 'ლიგა 0' }, open: false });
    expect(() => rules.next(s, 2_000)).toThrow(/kick_open/);
  });

  it('scores an answer by its rarity tier', () => {
    const obvious = rules.answer(open(), prompts[0], matcher, 'Northfield', 3_000);
    expect(obvious.result).toBe('ok');
    expect(obvious.state.res).toEqual([{ aid: 'north', tier: 0, pts: 10, left: (rules.KICK_MS - 2_000) / 100 }]);
    const rare = rules.answer(open(), prompts[0], matcher, 'sollen', 3_000);
    expect(rare.state.res[0]).toMatchObject({ aid: 'sollen', tier: 4, pts: 100 });
    expect(rules.score(rare.state)).toBe(100);
    expect(() => rules.answer(rare.state, prompts[0], matcher, 'Ostra', 3_100)).toThrow(/kick_closed/);
  });

  it('a wrong answer blocks for a moment and the kick stays open', () => {
    const wrong = rules.answer(open(), prompts[0], matcher, 'Unknown Town', 3_000);
    expect(wrong.result).toBe('wrong');
    expect(wrong.state).toMatchObject({ open: true, att: 1, lock: 3_000 + rules.WRONG_LOCK_MS });
    expect(rules.answer(wrong.state, prompts[0], matcher, 'Ostra', 3_500).result).toBe('locked');
    expect(rules.answer(wrong.state, prompts[0], matcher, 'Ostra', 4_100).result).toBe('ok');
  });

  it('takes the judge\'s word for an answer the list does not know', () => {
    const asStored = rules.answer(open(), prompts[0], matcher, 'ვარენი', 3_000, { fits: true, answer: 1, name: 'Varen City', tier: 4 });
    expect(asStored.state.res[0]).toMatchObject({ aid: 'varen', tier: 1, pts: 30 });
    const fresh = rules.answer(open(), prompt(0, true), matcher, 'Brenmoor', 3_000, { fits: true, answer: null, name: 'Brenmoor FC', tier: 3 });
    expect(fresh.state.res[0]).toMatchObject({ aid: 'j:brenmoorfc', name: 'Brenmoor FC', tier: 3, pts: 85 });
    expect(view(fresh.state).results[0].found).toBe('Brenmoor FC');
    expect(rules.answer(open(), prompts[0], matcher, 'Brenmoor', 3_000, { fits: false }).result).toBe('wrong');
  });

  it('the clock waits while an answer is with the judge, and no longer', () => {
    const deadline = 1_000 + rules.KICK_MS;
    const held = rules.hold(open(), deadline + 6_000);
    expect(held).toMatchObject({ jg: deadline + 6_000, ja: 1 });
    expect(rules.project(held, deadline + 5_000).open).toBe(true);
    expect(rules.project(held, deadline + 6_001)).toMatchObject({ open: false, end: 'time' });
    const settled = rules.answer(held, prompt(0, true), matcher, 'Brenmoor', deadline - 500, { fits: true, answer: null, name: 'Brenmoor FC', tier: 3 });
    expect(settled.state.jg).toBeUndefined();
    expect(settled.state.res[0]).toMatchObject({ pts: 85, left: 5 });
    expect(rules.answer(held, prompts[0], matcher, 'Brenmoor', deadline - 500).state.jg).toBeUndefined();
    expect(rules.next(settled.state, 90_000)).toMatchObject({ ja: 0 });
  });

  it('settles a kick whose clock ran out, past the network grace', () => {
    const s = open();
    const deadline = 1_000 + rules.KICK_MS;
    expect(rules.project(s, deadline + ANSWER_GRACE_MS).open).toBe(true);
    const late = rules.project(s, deadline + ANSWER_GRACE_MS + 1);
    expect(late).toMatchObject({ open: false, end: 'time' });
    expect(late.res).toEqual([{ aid: null, tier: null, pts: 0, left: 0 }]);
    expect(rules.settledAt(s, late)).toBe(deadline + ANSWER_GRACE_MS);
  });

  it('finishes after seven kicks with the points and the speed of the answered ones', () => {
    let s = rules.newState();
    const typed = ['Northfield', 'Varen City', 'Ostra', 'Kelm Rovers', 'Dunmar Athletic', 'Sollen', null];
    typed.forEach((text, i) => {
      s = rules.next(s, 10_000 * i);
      s = text ? rules.answer(s, prompts[i], matcher, text, 10_000 * i + 5_000).state : rules.project(s, 10_000 * i + rules.KICK_MS + ANSWER_GRACE_MS + 1);
    });
    expect(s.done).toBe(true);
    expect(rules.score(s)).toBe(10 + 30 + 60 + 85 + 100 + 100);
    expect(rules.speed(s)).toBe(6 * 200);
    expect(rules.MAX_SCORE).toBe(700);
    expect(() => rules.next(s, 99_000)).toThrow(/run_done/);
  });

  it('shows a settled kick in the language of the run, with the obvious answer and the rarest', () => {
    const s = rules.answer(open('ka'), prompts[0], matcher, 'Ostra', 3_000).state;
    const kick = view(s).settled!;
    expect(kick).toMatchObject({ found: 'Ostra', tier: 2, points: 60, total: 6, obvious: 'ნორთფილდი', rarest: ['Dunmar Athletic', 'Sollen'], reason: 'found' });
    expect(view(rules.answer(open(), prompts[0], matcher, 'Northfield', 3_000).state).settled!.obvious).toBeNull();
    expect(rules.reviewOf(prompts, 'en')[0]).toMatchObject({ found: null, obvious: 'Northfield United' });
  });

  it('a correction restarts an unfinished run and keeps its language', () => {
    expect(rules.rebase(rules.answer(open('ka'), prompts[0], matcher, 'Ostra', 3_000).state)).toEqual({ ...rules.newState(), lc: 'ka' });
  });
});

describe('sky shot judge', () => {
  const memory = () => {
    const rows = new Map<string, StoredJudgement & { refused: boolean }>();
    const store: JudgementStore = {
      get: async (q, key) => rows.get(`${q}|${key}`) ?? null,
      put: async (q, key, row) => { if (!rows.has(`${q}|${key}`)) rows.set(`${q}|${key}`, row); return rows.get(`${q}|${key}`)!; },
    };
    return { rows, store };
  };

  it('asks once, stores the verdict and answers from it afterwards', async () => {
    const { rows, store } = memory();
    let asked = 0;
    const ask = async () => { asked += 1; return { fits: true, name: 'Brenmoor FC', rarity: 3 }; };
    const first = await judge(prompt(0, true), matcher, 'brenmoor', { ask, store });
    expect(first).toEqual({ fits: true, answer: null, name: 'Brenmoor FC', tier: 3 });
    expect(await judge(prompt(0, true), matcher, 'Brenmoor', { ask, store })).toEqual(first);
    expect(asked).toBe(1);
    expect(rows.get('clubs-0|brenmoor')).toMatchObject({ fits: true, refused: false });
  });

  it('reads a new spelling of a stored answer as that answer, with its own rarity', async () => {
    const { store } = memory();
    const verdict = await judge(prompts[0], matcher, 'ვარენი', { ask: async () => ({ fits: true, name: 'Varen City', rarity: 4 }), store });
    expect(verdict).toEqual({ fits: true, answer: 1, name: 'Varen City', tier: 1 });
  });

  it('a question with a finite list refuses what the list does not hold and keeps it for HQ', async () => {
    const { rows, store } = memory();
    const verdict = await judge(prompts[0], matcher, 'brenmoor', { ask: async () => ({ fits: true, name: 'Brenmoor FC', rarity: 3 }), store });
    expect(verdict).toEqual({ fits: false });
    expect(rows.get('clubs-0|brenmoor')).toMatchObject({ fits: true, refused: true });
  });

  it('gives no verdict when the model gives none', async () => {
    const { rows, store } = memory();
    expect(await judge(prompts[0], matcher, 'anything', { ask: async () => null, store })).toBeNull();
    expect(rows.size).toBe(0);
  });
});

describe('sky shot question library', () => {
  const content: QuestionContent = { kind: 'club', question: { en: 'Name clubs of league 0' }, rule: '', open: true, answers: clubs };

  it('says why a question is not ready', () => {
    expect(problemsOf('clubs-0', content)).toEqual([]);
    expect(problemsOf('clubs-0', { ...content, answers: clubs.slice(0, 2) })[0]).toMatch(/answers/);
    expect(problemsOf('clubs-0', { ...content, answers: [...clubs, A('north-2', 'Northfield', 2)] }).join(' ')).toMatch(/spelling of two answers/);
    expect(problemsOf('clubs-0', { ...content, answers: clubs.slice(1) }).join(' ')).toMatch(/obvious/);
  });

  it('takes a judged answer into the list: a spelling of a stored answer, or a new answer', () => {
    const spelled = mergeAnswer('clubs-0', content, { typed: 'ვარენი', name: 'Varen City', tier: 4 });
    expect(spelled.answers).toHaveLength(clubs.length);
    expect(spelled.answers[1].alt).toEqual(['ვარენი']);
    const added = mergeAnswer('clubs-0', content, { typed: 'brenmor', name: 'Brenmoor FC', tier: 3 });
    expect(added.answers[added.answers.length - 1]).toEqual({ id: 'brenmoor-fc', name: { en: 'Brenmoor FC' }, alt: ['brenmor'], tier: 3 });
  });

  it('makes ids from English text and plans whole days only', () => {
    expect(slugOf('Name clubs Dago Orlen played for!')).toBe('name-clubs-dago-orlen-played-for');
    const ready = Array.from({ length: 16 }, (_, n) => prompt(n));
    expect(planDays(ready, 5).map((day) => day.map((p) => p.id))).toEqual([ready.slice(0, 7).map((p) => p.id), ready.slice(7, 14).map((p) => p.id)]);
    expect(planDays(ready, 1)).toHaveLength(1);
    expect(promptOf({ id: 'clubs-0', content })).toMatchObject({ id: 'clubs-0', open: true });
    expect(promptOf({ id: 'clubs-0', content: { kind: 'club' } })).toBeNull();
  });
});

describe('sky shot streak', () => {
  it('counts consecutive finished days up to today or yesterday', () => {
    expect(streakOf(['2026-12-13', '2026-12-12', '2026-12-10'], '2026-12-13')).toMatchObject({ current: 2, playedToday: true });
    expect(streakOf(['2026-12-12', '2026-12-11'], '2026-12-13')).toMatchObject({ current: 2, playedToday: false });
    expect(streakOf(['2026-12-10'], '2026-12-13').current).toBe(0);
  });
});
