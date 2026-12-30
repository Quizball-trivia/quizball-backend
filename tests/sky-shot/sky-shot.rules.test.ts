import { FOOTBALLER_NAMES_LOADING, footballerNamesOf, installFootballerNames } from '../../src/modules/footballers/footballers.names.js';
import { buildUniverse, type UniversePlayer } from '../../src/modules/footballers/footballers.universe.js';
import { describe, expect, it, vi } from 'vitest';
import { judge, judgeNow, settleLater, standing, type JudgeDeps, type JudgeOptions, type NewJudgement } from '../../src/modules/sky-shot/sky-shot.judge.js';
import { answerKey, buildMatcher } from '../../src/modules/sky-shot/sky-shot.match.js';
import { mergeAnswer, problemsOf, slugOf, type QuestionContent } from '../../src/modules/sky-shot/sky-shot.library.js';
import * as rules from '../../src/modules/sky-shot/sky-shot.rules.js';
import { nextBuildDay, planDays, promptOf } from '../../src/modules/sky-shot/sky-shot.seed.js';
import { streakOf } from '../../src/modules/sky-shot/sky-shot.streak.js';
import { config } from '../../src/core/config.js';
import { readingOf, searchedReading, type Check, type Reading } from '../../src/modules/open-answers/open-answers.check.js';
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
const view = (s: rules.RunState, disclose = false) => rules.publicState(s, '2026-12-13', prompts, 5_000, { ranked: true, disclose });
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

  it('takes a club typed with FC for that club, and no person', () => {
    const m = buildMatcher([A('a', 'Mossford', 0), A('b', 'FC Tarn', 1), A('c', 'Mossford FC Reserves', 2)], false);
    expect(['Mossford FC', 'fc mossford', 'Mossford F.C.', 'ФК Mossford'].map((t) => m.find(t))).toEqual([0, 0, 0, 0]);
    expect(m.find('FC Tarn')).toBe(1);
    // Another club than Mossford, perhaps; and the two letters alone are nobody.
    expect(['AFC Mossford', 'Mossford SC', 'FC', 'Vale FC'].map((t) => m.find(t))).toEqual([null, null, null, null]);
    expect(buildMatcher([A('a', 'Teo Brindle', 0)], true).find('Teo Brindle FC')).toBeNull();
  });

  it('forgives a typo in a long answer and none in a short one', () => {
    expect(matcher.find('Dunmar Athletik')).toBe(4);
    expect(matcher.find('Ostro')).toBe(2);
    expect(matcher.find('Kelm')).toBeNull();
    expect(buildMatcher([A('a', 'Oslo', 0), A('b', 'Osla', 1)], false).find('Osle')).toBeNull();
  });

  it('never takes a number for a typo, nor two letters of one short word', () => {
    const m = buildMatcher([A('a', 'Ostwick 04', 0), A('b', 'Darin Villo', 1), A('c', 'Brenmoorfield', 2)], true);
    expect(m.find('Ostwick 05')).toBeNull();
    expect(m.find('Ostwik 04')).toBe(0);
    expect(m.find('Darin Silvo')).toBeNull();
    expect(m.find('Darim Vilo')).toBe(1);
    expect(m.find('Brenmorfeild')).toBeNull();
    expect(m.find('Brenmorfielt')).toBe(2);
  });

  it('a person answers to the end of the name, with its particles', () => {
    const m = buildMatcher([A('a', 'Virgo van der Ploeg', 0), A('b', 'Serro Ramon Garda', 1)], true);
    for (const typed of ['van der Ploeg', 'der ploeg', 'PLOEG', 'vanderploeg', 'van der Ploeq']) expect(m.find(typed)).toBe(0);
    expect(m.find('Ramon Garda')).toBe(1);
  });

  it('what a name says in brackets to tell two people apart is never a surname', () => {
    const m = buildMatcher([A('a', 'Tavo Brenn (Northfield)', 0), A('b', 'Sarro (born 1990)', 1)], true);
    expect(m.find('Brenn')).toBe(0);
    for (const typed of ['Northfield', 'born 1990']) expect(m.find(typed)).toBeNull();
  });

  it('a name that ends in a word many names share answers to the surname, never to that word', () => {
    const m = buildMatcher([A('a', 'Miro Vale Junior', 0), A('b', 'Orlo Filho', 1)], true);
    for (const typed of ['Vale', 'Vale Junior', 'Miro Vale Junior', 'Miro Vale Júnior']) expect(m.find(typed)).toBe(0);
    for (const typed of ['Junior', 'Filho']) expect(m.find(typed)).toBeNull();
    // The same endings in the other scripts of the game.
    const local = buildMatcher([A('c', 'Miro Vale Junior', 0, { name: { en: 'Miro Vale Junior', ar: 'ميرو فالي جونيور', el: 'Μίρο Βάλε Τζούνιορ', ka: 'მირო ვალე ჟუნიორი', ru: 'Миро Вале Жуниор' } })], true);
    for (const typed of ['جونيور', 'Τζούνιορ', 'ჟუნიორი', 'Жуниор']) expect(local.find(typed)).toBeNull();
    for (const typed of ['فالي', 'Βάλε', 'ვალე', 'Вале']) expect(local.find(typed)).toBe(0);
  });

  it('never takes one country for another with a typo, in any language', () => {
    // Two country names one or two letters apart, read from the platform: no country name is written in this test.
    const [en, de] = [new Intl.DisplayNames(['en'], { type: 'region' }), new Intl.DisplayNames(['de'], { type: 'region' })];
    const [first, second] = [en.of('AT')!, en.of('AU')!];
    const m = buildMatcher([A('a', first, 0, { name: { en: first, de: de.of('AT')! } })], false);
    expect(m.find(second)).toBeNull();
    expect(m.find(`${first.slice(0, 4)}z${first.slice(4)}`)).toBe(0);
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

  it('takes a typo only when no check runs; a doubt or a "no" from the judge refuses it', () => {
    expect(matcher.exact('Dunmar Athletik')).toBeNull();
    expect(matcher.exact('Dunmar Athletic')).toBe(4);
    expect(rules.answer(open(), prompts[0], matcher, 'Dunmar Athletik', 3_000).result).toBe('ok');
    expect(rules.answer(open(), prompts[0], matcher, 'Dunmar Athletik', 3_000, null).result).toBe('wrong');
    expect(rules.answer(open(), prompts[0], matcher, 'Dunmar Athletik', 3_000, { fits: false }).result).toBe('wrong');
    expect(rules.answer(open(), prompts[0], matcher, 'Dunmar Athletic', 3_000, { fits: false }).result).toBe('ok');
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
    // Typed in another script, it is read back as typed: a judged answer has no translations.
    const georgian = rules.answer(open(), prompt(0, true), matcher, 'ბრენმური', 3_000, { fits: true, answer: null, name: 'Brenmoor FC', tier: 3 });
    expect(georgian.state.res[0]).toMatchObject({ aid: 'j:brenmoorfc', name: 'ბრენმური' });
    expect(rules.answer(open(), prompts[0], matcher, 'Brenmoor', 3_000, { fits: false }).result).toBe('wrong');
  });

  it('tells the player when nobody could settle an answer of an open question, and costs them no time', () => {
    const out = rules.answer(open(), prompt(0, true), matcher, 'Brenmoor', 3_000, null);
    expect(out.result).toBe('unsure');
    expect(out.state).toMatchObject({ open: true, lock: 0, last: { kind: 'unsure', text: 'Brenmoor' } });
    expect(rules.answer(open(), prompts[0], matcher, 'Brenmoor', 3_000, null).result).toBe('wrong');
  });

  it('the clock waits while an answer is with the judge, and no longer', () => {
    const deadline = 1_000 + rules.KICK_MS;
    const held = rules.hold(open(), deadline - 500, deadline + 5_500, true);
    // The hold's time is on the clock at once (within the cap): every reader of the deadline sees the same one.
    expect(held).toMatchObject({ jg: deadline + 5_500, jh: deadline - 500, jp: 6_000, dl: deadline + 6_000, gb: 6_000, ja: 1 });
    expect(rules.hold(open(), deadline - 500, deadline + 5_500, false).ja).toBe(0);
    expect(rules.pending(held, deadline + 5_500)).toBe(true);
    expect(view(held).checkingUntil).toBe(new Date(deadline + 5_500).toISOString());
    expect(rules.project(held, deadline + 5_000).open).toBe(true);
    // No verdict ever came (the server stopped): the wait stays given back, once, and the player can answer again.
    const orphan = rules.project(held, deadline + 5_501);
    expect(orphan).toMatchObject({ open: true, dl: deadline + 6_000, gb: 6_000 });
    expect(orphan.jg).toBeUndefined();
    expect(rules.pending(orphan, deadline + 5_501)).toBe(false);
    expect(view(orphan).checkingUntil).toBeNull();
    const timedOut = rules.project(held, deadline + 6_000 + ANSWER_GRACE_MS + 1);
    expect(timedOut).toMatchObject({ open: false, end: 'time' });
    // The sweep and an interactive read agree on when it ran out.
    expect(rules.settledAt(held, timedOut)).toBe(deadline + 6_000 + ANSWER_GRACE_MS);
    // A verdict in time is judged against the clock as it was when the answer was typed.
    const settled = rules.answer(rules.release(held), prompt(0, true), matcher, 'Brenmoor', deadline - 500, { fits: true, answer: null, name: 'Brenmoor FC', tier: 3 });
    expect(settled.state.jg).toBeUndefined();
    expect(settled.state.res[0]).toMatchObject({ pts: 85, left: 5 });
    expect(rules.next(settled.state, 90_000)).toMatchObject({ ja: 0, gb: 0 });
  });

  it('takes back the part of a hold a wrong verdict did not use, and refunds the wait only once', () => {
    const deadline = 1_000 + rules.KICK_MS;
    const held = rules.hold(open(), deadline - 15_000, deadline - 2_000, true);
    expect(held).toMatchObject({ dl: deadline + rules.GIVE_BACK_MS, gb: rules.GIVE_BACK_MS });
    const base = rules.release(held);
    expect(base).toMatchObject({ dl: deadline, gb: 0 });
    expect(base.jp).toBeUndefined();
    const wrong = rules.answer(base, prompts[0], matcher, 'Nowhere Town', deadline - 10_000, { fits: false });
    const after = rules.giveBack(wrong.state, 2_500);
    expect(after).toMatchObject({ dl: deadline + 2_500, gb: 2_500, lock: deadline - 10_000 + rules.WRONG_LOCK_MS + 2_500 });
    // A second hold has only what is left of the cap.
    expect(rules.hold(after, deadline - 5_000, deadline + 8_000, true)).toMatchObject({ jp: rules.GIVE_BACK_MS - 2_500, gb: rules.GIVE_BACK_MS });
  });

  describe('an answer looked up while the player plays on', () => {
    const right = { fits: true as const, answer: null, name: 'Brenmoor', tier: 3 };
    const T = 1_000;
    const waiting = (s = open()) => rules.answer(s, prompt(0, true), matcher, 'brenmoor', T + 5_000, 'later').state;

    it('leaves the kick open, costs no time, and is told as unconfirmed', () => {
      const out = rules.answer(open(), prompt(0, true), matcher, 'brenmoor', T + 5_000, 'later');
      expect(out).toMatchObject({ result: 'unsure', state: { open: true, lock: 0, ck: [{ k: 0, key: 'brenmoor', left: 200, at: T + 5_000 }] } });
      // Typed again later: the first time counts.
      expect(rules.answer(out.state, prompt(0, true), matcher, 'Brenmoor', T + 9_000, 'later').state.ck).toEqual(out.state.ck);
      expect(rules.publicState(out.state, 'd', prompts, T + 6_000, { ranked: true, disclose: false }).checks).toEqual([{ kick: 0, text: 'brenmoor', status: 'waiting', points: 0 }]);
      expect(rules.publicState(out.state, 'd', prompts, T + 5_001 + rules.CHECK_LIFE_MS, { ranked: true, disclose: false }).checks[0].status).toBe('unsure');
    });

    it('a right one settles the open kick with the time that was left when it was typed', () => {
      const s = rules.confirm(waiting(), 0, 'brenmoor', prompt(0, true), right);
      expect(s).toMatchObject({ open: false, end: 'found', last: { kind: 'ok', text: 'Brenmoor' }, res: [{ aid: 'j:brenmoor', pts: 85, left: 200 }], ck: [{ st: 'yes', pts: 85 }] });
      expect(rules.confirm(s, 0, 'brenmoor', prompt(0, true), right)).toBe(s);
    });

    it('a right one brings a kick lost to the clock back, also when the player is further on', () => {
      const lost = rules.project(waiting(), T + 60_000);
      expect(lost).toMatchObject({ end: 'time', res: [{ aid: null }] });
      expect(rules.confirm(lost, 0, 'brenmoor', prompt(0, true), right)).toMatchObject({ end: 'found', res: [{ pts: 85, left: 200 }] });
      const further = rules.next(lost, T + 61_000);
      const s = rules.confirm(further, 0, 'brenmoor', prompt(0, true), right);
      expect(s).toMatchObject({ r: 1, open: true, end: null, last: null, dl: further.dl, res: [{ pts: 85, left: 200 }] });
      expect([rules.score(s), rules.speed(s)]).toEqual([85, 200]);
    });

    it('counts instead of an easier answer typed after it, never instead of one worth as much or more', () => {
      const scored = rules.answer(waiting(), prompt(0, true), matcher, 'Varen City', T + 8_000).state;
      const better = rules.confirm(scored, 0, 'brenmoor', prompt(0, true), right);
      expect(better).toMatchObject({ end: 'found', last: { kind: 'ok', text: 'Brenmoor' }, res: [{ aid: 'j:brenmoor', tier: 3, pts: 85, left: 200 }], ck: [{ st: 'yes', pts: 55 }] });
      expect(rules.score(better)).toBe(85);
      for (const tier of [0, 1]) {
        const s = rules.confirm(scored, 0, 'brenmoor', prompt(0, true), { ...right, tier });
        expect(s.res).toEqual(scored.res);
        expect(s.ck).toMatchObject([{ st: 'yes' }]);
        expect(s.ck![0].pts).toBeUndefined();
      }
    });

    it('a wrong or unsettled one changes nothing', () => {
      expect(rules.confirm(waiting(), 0, 'brenmoor', prompt(0, true), { fits: false })).toMatchObject({ open: true, lock: 0, ck: [{ st: 'no' }] });
      expect(rules.confirm(waiting(), 0, 'brenmoor', prompt(0, true), null)).toMatchObject({ open: true, ck: [{ st: 'unsure' }] });
    });
  });

  it('gives the wait for a verdict back to the clock, but only so much a kick', () => {
    const s = rules.answer(open(), prompts[0], matcher, 'Nowhere Town', 3_000).state;
    const once = rules.giveBack(s, 6_000);
    expect(once).toMatchObject({ dl: s.dl! + 6_000, lock: s.lock + 6_000, gb: 6_000 });
    expect(rules.giveBack(once, 6_000)).toMatchObject({ dl: s.dl! + rules.GIVE_BACK_MS, gb: rules.GIVE_BACK_MS });
    expect(rules.giveBack(rules.answer(open(), prompts[0], matcher, 'Ostra', 3_000).state, 5_000).dl).toBeNull();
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

  it('shows a settled kick in the language of the run, with the obvious answer, and the rarest once the day is closed', () => {
    const s = rules.answer(open('ka'), prompts[0], matcher, 'Ostra', 3_000).state;
    expect(view(s).settled).toMatchObject({ found: 'Ostra', tier: 2, points: 60, total: 6, obvious: 'ნორთფილდი', rarest: null, reason: 'found' });
    expect(view(s).results[0].rarest).toBeNull();
    expect(view(s, true).settled!.rarest).toEqual(['Dunmar Athletic', 'Sollen']);
    expect(view(rules.answer(open(), prompts[0], matcher, 'Northfield', 3_000).state).settled!.obvious).toBeNull();
    expect(rules.reviewOf(prompts, 'en')[0]).toMatchObject({ found: null, obvious: 'Northfield United' });
  });

  it('a correction restarts an unfinished run and keeps its language', () => {
    expect(rules.rebase(rules.answer(open('ka'), prompts[0], matcher, 'Ostra', 3_000).state)).toEqual({ ...rules.newState(), lc: 'ka' });
  });
});

describe('sky shot judge', () => {
  const WAIT: JudgeOptions = { pool: 'ranked', waitMs: 2_000 };
  const says = (verdict: Reading['verdict'], name = 'Brenmoor FC', rarity = 3): Check => async () => ({ verdict, name, rarity, source: null });
  const never: Check = async () => { throw new Error('not expected'); };
  const fixture = (over: Partial<JudgeDeps> = {}) => {
    const rows = new Map<string, NewJudgement>();
    const asked = new Map<string, number>();
    const count = (k: string, n: number) => asked.set(k, (asked.get(k) ?? 0) + n);
    const deps: JudgeDeps = {
      store: {
        get: async (q, key) => { const had = rows.get(`${q}|${key}`); if (had) count(`${q}|${key}`, 1); return had ?? null; },
        put: async (q, key, row) => {
          const k = `${q}|${key}`;
          const had = rows.get(k);
          // As the store's upsert: a searched verdict replaces an undecided doubt (a searched one only when it settles it).
          if (!had || (had.unsure && had.pending !== false && ((row.searched && (!had.searched || !row.unsure)) || (row.fits && row.answerId !== null)))) rows.set(k, had ? { ...row, searched: had.searched || row.searched } : row);
          count(k, had && row.counted ? 0 : 1);
          return rows.get(k)!;
        },
        named: async (q, name) => standing([...rows].filter(([k, row]) => k.startsWith(`${q}|`) && row.name && !row.answerId && answerKey(row.name) === answerKey(name)).map(([, row]) => row)),
        touch: async (q, key) => { if (rows.has(`${q}|${key}`)) count(`${q}|${key}`, 1); },
      },
      recall: says('yes'), search: never, enabled: () => true, take: async () => true, ...over,
    };
    return { rows, asked, deps };
  };

  it('asks once, stores the verdict and answers from it afterwards', async () => {
    let asked = 0;
    const { rows, deps } = fixture({ recall: async (...args) => { asked += 1; return says('yes')(...args); } });
    const first = await judge(prompt(0, true), matcher, 'brenmoor', WAIT, deps);
    expect(first).toEqual({ fits: true, answer: null, name: 'Brenmoor FC', tier: 3 });
    expect(await judge(prompt(0, true), matcher, 'Brenmoor', WAIT, deps)).toEqual(first);
    expect(asked).toBe(1);
    expect(rows.get('clubs-0|brenmoor')).toMatchObject({ fits: true, refused: false, searched: false });
  });

  it('reads a new spelling of a stored answer as that answer, with its own rarity, whatever the model thinks of it', async () => {
    for (const verdict of ['yes', 'unsure', 'no'] as const) {
      const { deps } = fixture({ recall: says(verdict, 'Varen City', 4) });
      expect(await judge(prompts[0], matcher, 'ვარენი', WAIT, deps)).toEqual({ fits: true, answer: 1, name: 'Varen City', tier: 1 });
    }
  });

  it('takes a typo of a listed answer when the model says no and names nobody, and believes it when it names another', async () => {
    for (const isOpen of [false, true]) {
      const { rows, deps } = fixture({ recall: says('no', '') });
      const right = { fits: true, answer: 4, name: 'Dunmar Athletic', tier: 4 };
      expect(await judge(prompt(0, isOpen), matcher, 'Dunmar Athletik', WAIT, deps)).toEqual(right);
      expect([...rows.values()][0]).toMatchObject({ fits: true, answerId: 'dunmar', unsure: false, searched: false });
      expect(await judge(prompt(0, isOpen), matcher, 'Dunmar Athletik', WAIT, { ...deps, recall: never })).toEqual(right);
      const other = fixture({ recall: says('no', 'Dunmar Athletik') });
      expect(await judge(prompt(0, isOpen), matcher, 'Dunmar Athletik', WAIT, other.deps)).toEqual({ fits: false });
      for (const typed of ['Unknown Town', 'Dunmar Athletic B', 'Ostri']) expect(await judge(prompt(0, isOpen), matcher, typed, WAIT, fixture({ recall: says('no', '') }).deps)).toEqual({ fits: false });
    }
    // A doubt on an open question is still searched.
    const doubt = fixture({ recall: says('unsure', ''), search: says('no', '') });
    expect(await judge(prompt(0, true), matcher, 'Dunmar Athletik', WAIT, doubt.deps)).toEqual({ fits: false });
    // Two listed answers of one name: the one whose spelling was meant.
    const twins = [A('first', 'Niko Vale', 0), A('second', 'Niko Vale', 4, { alt: ['Red Falcon'] })];
    expect(await judge({ ...prompt(1), answers: twins }, buildMatcher(twins, true), 'Red Falkon', WAIT, fixture({ recall: says('no', '') }).deps)).toMatchObject({ fits: true, answer: 1, tier: 4 });
  });

  it('judges an answer once, however it is spelled, when the verdict is a yes or was confirmed', async () => {
    const yes = fixture({ recall: says('yes', 'Brenmoor FC') });
    await judge(prompt(0, true), matcher, 'Brenmoor', WAIT, yes.deps);
    expect(await judge(prompt(0, true), matcher, 'Brenmoor FC', WAIT, { ...yes.deps, recall: says('no', 'Brenmoor FC') })).toMatchObject({ fits: true });
    const searched = fixture({ recall: says('unsure', 'Brenmoor FC'), search: says('no', 'Brenmoor FC') });
    await judge(prompt(0, true), matcher, 'Brenmoor', WAIT, searched.deps);
    expect(await judge(prompt(0, true), matcher, 'Brenmoor FC', WAIT, { ...searched.deps, recall: says('yes', 'Brenmoor FC'), search: never })).toEqual({ fits: false });
  });

  it('a no from memory alone covers only the text it was given for: another spelling is asked once on its own', async () => {
    const { deps } = fixture({ recall: says('no', 'Brenmoor FC') });
    expect(await judge(prompt(0, true), matcher, 'Brenmoor', WAIT, deps)).toEqual({ fits: false });
    const recall = vi.fn(says('yes', 'Brenmoor FC'));
    for (let i = 0; i < 3; i += 1) expect(await judge(prompt(0, true), matcher, 'Brenmoor FC', WAIT, { ...deps, recall })).toMatchObject({ fits: true, tier: 3 });
    expect(recall).toHaveBeenCalledTimes(1);
    expect(await judge(prompt(0, true), matcher, 'Brenmoor', WAIT, { ...deps, recall: never })).toEqual({ fits: false });
  });

  it('asks a search when the model says yes to a name the text does not look like', async () => {
    const search = vi.fn(says('no', 'Unknown Town'));
    expect(await judge(prompt(0, true), matcher, 'Unknown Town', WAIT, fixture({ recall: says('yes', 'Brenmoor FC'), search }).deps)).toEqual({ fits: false });
    expect(search).toHaveBeenCalledTimes(1);
    // Nor is it a listed answer because the model named one.
    expect(await judge(prompt(0, true), matcher, 'Unknown Town', WAIT, fixture({ recall: says('yes', 'Dunmar Athletic'), search }).deps)).toEqual({ fits: false });
  });

  it('never takes a second team or another letter for a typo of a listed club', async () => {
    const clubs = [A('dun', 'FC Dunmarket', 1, { alt: ['Dunmarket'] }), A('div', 'Division B', 2), A('var', 'Varenholm', 3, { alt: ['Варенхольм'] })];
    const ask = (typed: string) => judge({ ...prompt(0), answers: clubs }, buildMatcher(clubs, false), typed, WAIT, fixture({ recall: says('no', '') }).deps);
    for (const typed of ['Dunmarket B', 'Dunmarket W', 'Division A', 'Varenholm B', 'Варенхольм Б', 'DunmarketB', 'DunmarketW', 'VarenholmB', 'ADunmarket']) expect(await ask(typed), typed).toEqual({ fits: false });
    expect(await ask('Dunmarkett')).toMatchObject({ fits: true, answer: 0 });
    expect(await ask('Варенхолм')).toMatchObject({ fits: true, answer: 2 });
  });

  it('never takes another footballer for a typo of a listed one', async () => {
    const answers = [A('mario', 'Mario Veldan', 1, { alt: ['Марио Велдан', 'Μάριο Βέλνταν', 'მარიო ველდანი'] }), A('ana', 'Ana Silder', 4), A('teo', 'Teo Dimitran', 3), A('ugo', 'Ugo Harvelson', 2, { name: { en: 'Ugo Harvelson', ka: 'უგო ჰარველსონი' } }), A('sami', 'Sami Al-Torvani', 4, { alt: ['Al-Torvani'] }), A('beni', 'Beni Garvandin Junior', 4, { name: { en: 'Beni Garvandin Junior', ka: 'ბენი გარვანდინი' } })];
    const people = { ...prompt(0, true), kind: 'footballer' as const, answers };
    const { rows, deps } = fixture({ recall: says('no', '') });
    const ask = (typed: string) => judge(people, buildMatcher(answers, true), typed, WAIT, deps);
    const names = footballerNamesOf(buildUniverse('r', [
      ['p-mario', 'Mario Veldan', ['მარიო ველდანი']], ['p-marco', 'Marco Veldan', ['მარკო ველდანი']], ['p-ana', 'Ana Silder', []], ['p-teo', 'Teo Dimitran', []],
      ['p-ivo', 'Ivo Dimitram', []], ['p-ugo', 'Ugo Harvelson', []], ['p-sami', 'Sami Al-Torvani', []], ['p-omar', 'Omar Al-Torvami', []],
      ['p-rui', 'Rui', ['Rui Harvelsom', 'რუი ჰარველსომი']], ['p-gio', 'Gio Garvandim Junior', []],
    ].map(([pid, name, aliases]) => ({ pid, name, game: name, fame: 30, aliases }) as UniversePlayer)));
    try {
      // The names are not loaded: refused, and nothing is kept for later.
      for (const loading of [FOOTBALLER_NAMES_LOADING, null]) {
        installFootballerNames(loading);
        expect(await ask('Maria Veldan')).toEqual({ fits: false });
        expect(await ask('Marco Veldan')).toEqual({ fits: false });
        expect(rows.size).toBe(0);
      }
      installFootballerNames(names);
      expect(await ask('Maria Veldan')).toMatchObject({ fits: true, answer: 0 });
      expect(await ask('მარიო ველდანნი')).toMatchObject({ fits: true, answer: 0 });
      expect(await ask('Harvelsen')).toMatchObject({ fits: true, answer: 3 });
      expect(await ask('Al-Torvany')).toMatchObject({ fits: true, answer: 4 });
      expect(await ask('Teo Dimitram')).toMatchObject({ fits: true, answer: 2 });
      // One slip in a surname of six letters, as every game takes it.
      expect(await ask('Silver')).toMatchObject({ fits: true, answer: 1 });
      // Another footballer's whole name, his surname, an initial, and scripts whose names are not loaded.
      for (const typed of ['Marco Veldan', 'მარკო ველდანი', 'Dimitram', 'J. Dimitran', 'JDimitran', 'Al-Torvami', 'Harvelsom', 'ჰარველსომი', 'Garvandim Junior', 'Марко Велдан', 'Μάρκο Βέλνταν']) expect(await ask(typed), typed).toEqual({ fits: false });
    } finally {
      installFootballerNames(null);
    }
  });

  it('takes a listed footballer the shared reader knows before any check, but not past what a person decided or a check read as somebody else', async () => {
    const answers = [A('mario', 'Mario Veldanski', 1), A('ana', 'Ana Silder', 4)];
    const people = { ...prompt(0, true), kind: 'footballer' as const, answers };
    const { rows, deps } = fixture({ recall: never as never });
    const ask = (typed: string) => judge(people, buildMatcher(answers, true), typed, WAIT, deps);
    const row = { typed: 'veldanskij', fits: false, name: null, tier: null, answerId: null, unsure: false, searched: true, refused: false, source: null, model: 'test' };
    installFootballerNames(footballerNamesOf(buildUniverse('k', [{ pid: 'p-mario', name: 'Mario Veldanski', game: 'Veldanski', fame: 60, aliases: [] }, { pid: 'p-ana', name: 'Ana Silder', game: 'Silder', fame: 30, aliases: [] }])));
    try {
      expect(await ask('veldanskij')).toMatchObject({ fits: true, answer: 0, name: 'Mario Veldanski', tier: 1 });
      expect(rows.size).toBe(0);
      rows.set('clubs-0|veldanskij', row as never);
      expect(await ask('veldanskij')).toMatchObject({ fits: true, answer: 0 });
      rows.set('clubs-0|veldanskij', { ...row, name: 'Rian Veldansko' } as never);
      expect(await ask('veldanskij')).toEqual({ fits: false });
      rows.set('clubs-0|veldanskij', { ...row, pending: false } as never);
      expect(await ask('veldanskij')).toEqual({ fits: false });
    } finally { installFootballerNames(null); }
  });

  it('without time for a check only a stored verdict answers, and no model is asked', async () => {
    const { deps } = fixture();
    const none = { ...WAIT, waitMs: 0 };
    expect(await judge(prompt(0, true), matcher, 'brenmoor', none, { ...deps, recall: never })).toBeNull();
    await judge(prompt(0, true), matcher, 'brenmoor', WAIT, deps);
    expect(await judge(prompt(0, true), matcher, 'brenmoor', none, { ...deps, recall: never })).toMatchObject({ fits: true, tier: 3 });
  });

  it('a question with a finite list refuses what the list does not hold, without a search, and keeps it for HQ', async () => {
    const { rows, deps } = fixture();
    expect(await judge(prompts[0], matcher, 'brenmoor', WAIT, deps)).toEqual({ fits: false });
    expect(rows.get('clubs-0|brenmoor')).toMatchObject({ fits: true, refused: true });
    expect(await judge(prompts[0], matcher, 'tarnwick', WAIT, { ...deps, recall: says('unsure', 'Tarnwick') })).toEqual({ fits: false });
    expect(rows.get('clubs-0|tarnwick')).toMatchObject({ fits: false, unsure: true });
  });

  it('searches when the model is not sure, and the search decides', async () => {
    const { rows, deps } = fixture({ recall: says('unsure'), search: async () => ({ verdict: 'yes', name: 'Brenmoor FC', rarity: 4, source: 'https://example.test/a' }) });
    expect(await judge(prompt(0, true), matcher, 'brenmoor', WAIT, deps)).toMatchObject({ fits: true, tier: 4 });
    expect(rows.get('clubs-0|brenmoor')).toMatchObject({ searched: true, source: 'https://example.test/a' });
  });

  it('on the subscription nobody waits for a search that cannot end in time: it goes on, and whoever types the answer next has it', async () => {
    config.ANSWER_CHECKER_URL = 'http://checker.test';
    let end = (_: Reading) => {};
    const search = vi.fn(() => new Promise<Reading>((resolve) => { end = resolve; }));
    const { deps } = fixture({ recall: says('unsure'), search });
    try {
      const began = Date.now();
      expect(await judge(prompt(0, true), matcher, 'brenmoor', { ...WAIT, waitMs: 6_000 }, deps)).toBeNull();
      expect(Date.now() - began).toBeLessThan(1_000);
      const next = judge(prompt(0, true), matcher, 'brenmoor', { ...WAIT, waitMs: 6_000 }, deps);
      setTimeout(() => end({ verdict: 'yes', name: 'Brenmoor FC', rarity: 4, source: 'https://example.test/a' }), 50);
      expect(await next).toMatchObject({ fits: true, tier: 4 });
      expect(search).toHaveBeenCalledTimes(1);
    } finally { config.ANSWER_CHECKER_URL = undefined; }
  });

  it('on the subscription the check is charged to the kick before the player goes on without the search', async () => {
    config.ANSWER_CHECKER_URL = 'http://checker.test';
    const admitted = vi.fn();
    let end = (_: null) => {};
    const { rows, deps } = fixture({ search: () => new Promise<null>((resolve) => { end = resolve; }), take: () => new Promise((resolve) => { setTimeout(() => resolve(true), 30); }) });
    rows.set('clubs-0|brenmoor', { typed: 'brenmoor', fits: false, name: 'Brenmoor', tier: null, answerId: null, unsure: true, searched: false, refused: false, source: null, model: 'test' });
    try {
      expect(await judge(prompt(0, true), matcher, 'brenmoor', { ...WAIT, waitMs: 6_000, admitted }, deps)).toBeNull();
      expect(admitted).toHaveBeenCalledTimes(1);
      end(null);
      await vi.waitFor(() => expect(rows.get('clubs-0|brenmoor')).toMatchObject({ searched: true }));
    } finally { config.ANSWER_CHECKER_URL = undefined; }
  });

  it('on the subscription a player with the full wait is told what the search found', async () => {
    config.ANSWER_CHECKER_URL = 'http://checker.test';
    const { deps } = fixture({ recall: says('unsure'), search: async () => { await new Promise((r) => setTimeout(r, 60)); return { verdict: 'yes', name: 'Brenmoor FC', rarity: 4, source: 'https://example.test/a' }; } });
    try {
      expect(await judge(prompt(0, true), matcher, 'brenmoor', { ...WAIT, waitMs: 9_500 }, deps)).toMatchObject({ fits: true, tier: 4 });
    } finally { config.ANSWER_CHECKER_URL = undefined; }
  });

  it('what nobody could settle stays unsettled for the next player, without asking again', async () => {
    const search = vi.fn(says('unsure'));
    const { rows, deps } = fixture({ recall: says('unsure'), search });
    expect(await judge(prompt(0, true), matcher, 'brenmoor', WAIT, deps)).toBeNull();
    expect(await judge(prompt(0, true), matcher, 'brenmoor', WAIT, deps)).toBeNull();
    expect(search).toHaveBeenCalledTimes(1);
    expect(rows.get('clubs-0|brenmoor')).toMatchObject({ unsure: true, fits: false, searched: true });
  });

  it('a doubt stored when practice had no search left is still searched for a ranked player', async () => {
    const recall = vi.fn(says('unsure'));
    const search = vi.fn(async () => ({ verdict: 'yes' as const, name: 'Brenmoor FC', rarity: 4, source: 'https://example.test/b' }));
    const { rows, deps } = fixture({ recall, search, take: async (step, pool) => step === 'recall' || pool === 'ranked' });
    expect(await judge(prompt(0, true), matcher, 'brenmoor', { ...WAIT, pool: 'practice' }, deps)).toBeNull();
    expect(rows.get('clubs-0|brenmoor')).toMatchObject({ unsure: true, searched: false });
    expect(await judge(prompt(0, true), matcher, 'brenmoor', { ...WAIT, pool: 'ranked' }, deps)).toMatchObject({ fits: true, tier: 4 });
    expect(rows.get('clubs-0|brenmoor')).toMatchObject({ fits: true, unsure: false, searched: true });
    expect(recall).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('a stored doubt is searched once however many type it, never without time, and never after HQ decided it', async () => {
    const search = vi.fn(async () => ({ verdict: 'yes' as const, name: 'Brenmoor FC', rarity: 4, source: 'https://example.test/d' }));
    const doubt = { typed: 'brenmoor', fits: false, name: 'Brenmoor', tier: null, answerId: null, unsure: true, searched: false, refused: false, source: null, model: 'test' };
    const { rows, deps } = fixture({ search });
    rows.set('clubs-0|brenmoor', doubt);
    expect(await judge(prompt(0, true), matcher, 'brenmoor', { ...WAIT, waitMs: 0 }, deps)).toBeNull();
    expect(search).not.toHaveBeenCalled();
    const all = await Promise.all([1, 2, 3].map(() => judge(prompt(0, true), matcher, 'brenmoor', WAIT, deps)));
    expect(all.every((v) => v?.fits)).toBe(true);
    expect(search).toHaveBeenCalledTimes(1);
    rows.set('clubs-0|tarnwick', { ...doubt, typed: 'tarnwick', name: 'Tarnwick', pending: false });
    expect(await judge(prompt(0, true), matcher, 'tarnwick', WAIT, deps)).toBeNull();
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('a search turned away by an empty practice pool leaves a ranked player their own search', async () => {
    const doubt = { typed: 'brenmoor', fits: false, name: 'Brenmoor', tier: null, answerId: null, unsure: true, searched: false, refused: false, source: null, model: 'test' };
    const search = vi.fn(async () => ({ verdict: 'yes' as const, name: 'Brenmoor FC', rarity: 4, source: 'https://example.test/g1' }));
    const take = async (_step: string, pool: string) => { await new Promise((r) => setTimeout(r, 30)); return pool === 'ranked'; };
    const { rows, deps } = fixture({ search, take });
    rows.set('clubs-0|brenmoor', doubt);
    const [practice, ranked] = await Promise.all([
      judge(prompt(0, true), matcher, 'brenmoor', { ...WAIT, pool: 'practice' }, deps),
      judge(prompt(0, true), matcher, 'brenmoor', { ...WAIT, pool: 'ranked' }, deps),
    ]);
    expect(practice).toBeNull();
    expect(ranked).toMatchObject({ fits: true, tier: 4 });
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('two pools unsure at once share one search, and its sourced verdict is what both get', async () => {
    const search = vi.fn(async () => { await new Promise((r) => setTimeout(r, 20)); return { verdict: 'yes' as const, name: 'Brenmoor FC', rarity: 4, source: 'https://example.test/g2' }; });
    const { rows, asked, deps } = fixture({ recall: says('unsure'), search });
    const both = await Promise.all((['practice', 'ranked'] as const).map((pool) => judge(prompt(0, true), matcher, 'brenmoor', { ...WAIT, pool }, deps)));
    expect(both.every((v) => v?.fits)).toBe(true);
    expect(search).toHaveBeenCalledTimes(1);
    expect(rows.get('clubs-0|brenmoor')).toMatchObject({ fits: true, searched: true });
    await new Promise((r) => setTimeout(r, 0));
    expect(asked.get('clubs-0|brenmoor')).toBe(2);
  });

  it('a search allowance that answers after the player stopped waiting searches nothing and is not counted for the kick', async () => {
    const doubt = { typed: 'brenmoor', fits: false, name: 'Brenmoor', tier: null, answerId: null, unsure: true, searched: false, refused: false, source: null, model: 'test' };
    const search = vi.fn(async () => ({ verdict: 'yes' as const, name: 'Brenmoor FC', rarity: 4, source: null }));
    const admitted = vi.fn();
    const { rows, deps } = fixture({ search, take: async () => { await new Promise((r) => setTimeout(r, 1_800)); return true; } });
    rows.set('clubs-0|brenmoor', doubt);
    expect(await judge(prompt(0, true), matcher, 'brenmoor', { ...WAIT, waitMs: 1_600, admitted }, deps)).toBeNull();
    await new Promise((r) => setTimeout(r, 300));
    expect(search).not.toHaveBeenCalled();
    expect(admitted).not.toHaveBeenCalled();
  });

  it('counts every player who typed it, also those who waited for another player\'s check', async () => {
    const { asked, deps } = fixture({ recall: async (...args) => { await new Promise((r) => setTimeout(r, 10)); return says('yes')(...args); } });
    await Promise.all([1, 2, 3].map(() => judge(prompt(0, true), matcher, 'brenmoor', WAIT, deps)));
    await new Promise((r) => setTimeout(r, 0));
    expect(asked.get('clubs-0|brenmoor')).toBe(3);
  });

  it('a doubt stored by one pool gives way to another pool reading the typed text as a listed answer', async () => {
    const doubt = { typed: 'varenn citi', fits: false, name: 'Varenn', tier: null, answerId: null, unsure: true, searched: false, refused: false, source: null, model: 'test' };
    const { rows, deps } = fixture();
    const stored = await deps.store.put('clubs-0', 'varenncity', doubt);
    expect(stored).toMatchObject({ unsure: true });
    const again = await deps.store.put('clubs-0', 'varenncity', { ...doubt, fits: true, name: 'Varen City', tier: 1, answerId: 'varen', unsure: false });
    expect(again).toMatchObject({ fits: true, answerId: 'varen' });
    expect(rows.get('clubs-0|varenncity')).toMatchObject({ fits: true, unsure: false });
  });

  it('a search slower than the wait gives this player no verdict and the next one the answer', async () => {
    let finish = (_: Reading) => undefined as void;
    let recalls = 0;
    const { deps } = fixture({
      recall: async (...args) => { recalls += 1; return says('unsure')(...args); },
      search: () => new Promise((resolve) => { finish = resolve; }),
    });
    expect(await judge(prompt(0, true), matcher, 'brenmoor', { ...WAIT, waitMs: 1_600 }, deps)).toBeNull();
    const second = judge(prompt(0, true), matcher, 'brenmoor', WAIT, deps);
    await Promise.resolve();
    finish({ verdict: 'yes', name: 'Brenmoor FC', rarity: 3, source: null });
    expect(await second).toMatchObject({ fits: true });
    expect(recalls).toBe(1);
  });

  it('gives no verdict and stores nothing when it is off, out of checks or the model says nothing', async () => {
    for (const over of [{ enabled: () => false, recall: never }, { take: async () => false, recall: never }, { recall: async () => null }] as Array<Partial<JudgeDeps>>) {
      const { rows, deps } = fixture(over);
      expect(await judge(prompt(0, true), matcher, 'anything', WAIT, deps)).toBeNull();
      expect(rows.size).toBe(0);
    }
    const { deps } = fixture({ recall: says('unsure'), take: async (step) => step === 'recall' });
    expect(await judge(prompt(0, true), matcher, 'anything', WAIT, deps)).toBeNull();
  });

  describe('in the daily game nobody waits for a search', () => {
    const found = { verdict: 'yes' as const, name: 'Brenmoor FC', rarity: 4, source: 'https://example.test/a' };
    const settle = (deps: JudgeDeps, typed = 'brenmoor', question = prompt(0, true)) => settleLater(question, matcher, typed, 'ranked', deps);

    it('what the model knows is the verdict; what it does not know is for later, and it is asked once', async () => {
      expect(await judgeNow(prompt(0, true), matcher, 'brenmoor', WAIT, fixture().deps)).toMatchObject({ fits: true, tier: 3 });
      const recall = vi.fn(says('unsure'));
      const admitted = vi.fn();
      const { rows, asked, deps } = fixture({ recall });
      for (let n = 0; n < 2; n += 1) expect(await judgeNow(prompt(0, true), matcher, 'brenmoor', { ...WAIT, admitted }, deps)).toBe('later');
      expect(recall).toHaveBeenCalledTimes(1);
      expect(admitted).toHaveBeenCalledTimes(2);
      expect(rows.get('clubs-0|brenmoor')).toMatchObject({ unsure: true, searched: false });
      expect(asked.get('clubs-0|brenmoor')).toBe(2);
    });

    it('a model too slow to answer is for later too, also on a finite list; without a check there is no later', async () => {
      const slow = fixture({ recall: async () => null });
      expect(await judgeNow(prompt(0, true), matcher, 'brenmoor', WAIT, slow.deps)).toBe('later');
      expect(await judgeNow(prompts[0], matcher, 'brenmoor', WAIT, slow.deps)).toBe('later');
      for (const over of [{ enabled: () => false }, { take: async () => false }] as Array<Partial<JudgeDeps>>) {
        expect(await judgeNow(prompt(0, true), matcher, 'brenmoor', WAIT, fixture({ recall: never, ...over }).deps)).toBeNull();
      }
      const { rows, deps } = fixture({ recall: never });
      expect(await judgeNow(prompt(0, true), matcher, 'brenmoor', { ...WAIT, waitMs: 0 }, deps)).toBeNull();
      expect(rows.size).toBe(0);
    });

    it('the search settles it for everybody; an answer it leaves open is not looked up again', async () => {
      const { asked, deps } = fixture({ recall: says('unsure'), search: async () => found });
      await judgeNow(prompt(0, true), matcher, 'brenmoor', WAIT, deps);
      expect(await settle(deps)).toMatchObject({ verdict: { fits: true, tier: 4 } });
      expect(await judgeNow(prompt(0, true), matcher, 'brenmoor', WAIT, deps)).toMatchObject({ fits: true, tier: 4 });
      const open = fixture({ recall: says('unsure'), search: says('unsure') });
      await judgeNow(prompt(0, true), matcher, 'brenmoor', WAIT, open.deps);
      expect(await settle(open.deps)).toEqual({ verdict: null });
      expect(await judgeNow(prompt(0, true), matcher, 'brenmoor', WAIT, open.deps)).toBeNull();
      expect(asked.get('clubs-0|brenmoor')).toBeGreaterThan(0);
    });

    it('gives the search as long as its caller allows (the show less than the daily game)', async () => {
      for (const [searchMs, given] of [[45_000, 45_000], [undefined, 25_000]] as const) {
        const search = vi.fn(async (..._: Parameters<JudgeDeps['search']>) => found);
        await settle(fixture({ recall: says('unsure'), search, ...(searchMs ? { searchMs } : {}) }).deps);
        expect(search.mock.calls[0]![2]).toBe(given);
      }
    });

    it('asks the model first when it was too slow before, and searches a finite list never', async () => {
      const search = vi.fn(async () => found);
      expect(await settle(fixture({ recall: says('no'), search }).deps)).toEqual({ verdict: { fits: false } });
      expect(await settle(fixture({ recall: says('unsure'), search }).deps, 'brenmoor', prompts[0])).toEqual({ verdict: { fits: false } });
      expect(search).not.toHaveBeenCalled();
    });

    it('asks the model once for players who type it at the same moment, and counts each of them', async () => {
      const recall = vi.fn(async (...args: Parameters<ReturnType<typeof says>>) => { await new Promise((r) => setTimeout(r, 30)); return says('yes')(...args); });
      const take = vi.fn(async () => true);
      const admitted = vi.fn();
      const { asked, deps } = fixture({ recall, take });
      const three = await Promise.all([1, 2, 3].map(() => judgeNow(prompt(0, true), matcher, 'brenmoor', { ...WAIT, admitted }, deps)));
      expect(three).toEqual(Array(3).fill(expect.objectContaining({ fits: true, tier: 3 })));
      expect([recall, take, admitted].map((fn) => fn.mock.calls.length)).toEqual([1, 1, 1]);
      await vi.waitFor(() => expect(asked.get('clubs-0|brenmoor')).toBe(3));
    });

    it('a question slower than the player waits is not asked again: the background check goes on with its answer', async () => {
      for (const verdict of ['no', 'unsure'] as const) {
        const search = vi.fn(async () => found);
        let answer = (): void => undefined;
        const answered = new Promise<void>((resolve) => { answer = resolve; });
        const recall = vi.fn(async (...args: Parameters<ReturnType<typeof says>>) => { await answered; return says(verdict)(...args); });
        const { deps } = fixture({ recall, search });
        expect(await judgeNow(prompt(0, true), matcher, 'brenmoor', { ...WAIT, waitMs: 1_600 }, deps)).toBe('later');
        const background = settle(deps);
        answer();
        expect(await background).toMatchObject({ verdict: { fits: verdict === 'unsure' } });
        expect(recall).toHaveBeenCalledTimes(1);
        expect(search).toHaveBeenCalledTimes(verdict === 'unsure' ? 1 : 0);
      }
    });

    it('counts a check of the kick also when the allowance is slower than the player', async () => {
      const admitted = vi.fn();
      const { deps } = fixture({ take: async () => { await new Promise((r) => setTimeout(r, 1_700)); return true; } });
      expect(await judgeNow(prompt(0, true), matcher, 'brenmoor', { ...WAIT, waitMs: 1_550, admitted }, deps)).toBe('later');
      expect(admitted).toHaveBeenCalled();
      expect(await settle(deps)).toMatchObject({ verdict: { fits: true } });
    });

    it('still searches when somebody else\'s doubt was stored while the model was asked', async () => {
      const search = vi.fn(async () => found);
      const race = (): JudgeDeps => {
        const { rows, deps } = fixture({ search });
        return { ...deps, recall: async (...args) => {
          rows.set('clubs-0|brenmoor', { typed: 'brenmoor', fits: false, name: null, tier: null, answerId: null, refused: false, unsure: true, searched: false, source: null, model: null } as unknown as NewJudgement);
          return says('yes')(...args);
        } };
      };
      expect(await judgeNow(prompt(0, true), matcher, 'brenmoor', WAIT, race())).toBe('later');
      expect(await settle(race())).toMatchObject({ verdict: { fits: true, tier: 4 } });
      expect(search).toHaveBeenCalledTimes(1);
    });

    it('says "not now" and keeps the doubt while the checker is busy, away or out of searches', async () => {
      for (const over of [{ search: async () => null }, { take: async (step: string) => step === 'recall' }] as Array<Partial<JudgeDeps>>) {
        const { rows, deps } = fixture({ recall: says('unsure'), ...over });
        expect(await settle(deps)).toBeNull();
        expect(rows.get('clubs-0|brenmoor')).toMatchObject({ unsure: true, searched: false });
      }
    });
  });

  it('reads only a whole reply, and accepts nothing without a name', () => {
    expect(readingOf({ verdict: 'yes', name: ' Varen ', rarity: 2, source: 'javascript:x' })).toEqual({ verdict: 'yes', name: 'Varen', rarity: 2, source: null });
    expect(readingOf({ verdict: 'yes', name: '', rarity: 2 })).toMatchObject({ verdict: 'unsure' });
    expect(readingOf({ verdict: 'unsure', name: '', rarity: 2 })).toMatchObject({ verdict: 'unsure' });
    expect(readingOf({ verdict: 'maybe', name: 'Varen', rarity: 2 })).toBeNull();
    expect(readingOf(null)).toBeNull();
  });

  it('believes a search only when it found pages and names one of them', () => {
    const found = { type: 'web_search_tool_result', content: [{ type: 'web_search_result', url: 'https://www.example.test/clubs/brenmoor/' }] };
    const says = (verdict: string, source: string) => ({ type: 'tool_use', name: 'give_verdict', input: { verdict, name: 'Brenmoor FC', rarity: 3, source } });
    expect(searchedReading([found, says('yes', 'https://example.test/clubs/brenmoor#history')])).toMatchObject({ verdict: 'yes', source: 'https://www.example.test/clubs/brenmoor/' });
    expect(searchedReading([found, says('yes', 'https://invented.test/page')])).toMatchObject({ verdict: 'unsure', source: null });
    // A "no" settles nothing without a page either.
    expect(searchedReading([found, says('no', '')])).toMatchObject({ verdict: 'unsure', source: null });
    expect(searchedReading([found, says('no', 'https://example.test/clubs/brenmoor')])).toMatchObject({ verdict: 'no' });
    // Another record on the same site is another page; a tracking tag is not.
    const record = { type: 'web_search_tool_result', content: [{ type: 'web_search_result', url: 'https://example.test/player?id=101' }] };
    expect(searchedReading([record, says('yes', 'https://example.test/player?id=202')])).toMatchObject({ verdict: 'unsure' });
    expect(searchedReading([record, says('yes', 'https://example.test/player?utm_source=x&id=101')])).toMatchObject({ verdict: 'yes' });
    expect(searchedReading([record, says('yes', 'https://example.test/Player?id=101')])).toMatchObject({ verdict: 'unsure' });
    expect(searchedReading([says('yes', 'https://example.test/clubs/brenmoor')])).toBeNull();
    expect(searchedReading([{ type: 'web_search_tool_result', content: { type: 'web_search_tool_result_error', error_code: 'unavailable' } }, says('yes', 'https://example.test/x')])).toBeNull();
  });
});

describe('sky shot question library', () => {
  // Every language the game supports, the same text in each where the fixture gives none.
  const full = (name: rules.SkyShotAnswer['name']) => Object.fromEntries(rules.LOCALES.map((locale) => [locale, name[locale] ?? name.en])) as rules.SkyShotAnswer['name'];
  const content: QuestionContent = { kind: 'club', question: full({ en: 'Name clubs of league 0' }), rule: '', open: true, answers: clubs.map((a) => ({ ...a, name: full(a.name) })) };

  it('says why a question is not ready', () => {
    expect(problemsOf('clubs-0', content)).toEqual([]);
    // An answer stored without other spellings (the field is optional) is read as having none.
    expect(problemsOf('clubs-0', { ...content, answers: content.answers.map(({ alt: _alt, ...a }) => a) } as unknown as QuestionContent)).toEqual([]);
    expect(problemsOf('clubs-0', { ...content, answers: content.answers.slice(0, 2) })[0]).toMatch(/answers/);
    expect(problemsOf('clubs-0', { ...content, answers: [...content.answers, A('north-2', 'Northfield', 2)] }).join(' ')).toMatch(/spelling of two answers/);
    expect(problemsOf('clubs-0', { ...content, answers: content.answers.slice(1) }).join(' ')).toMatch(/obvious/);
    const long = 'L'.repeat(61);
    expect(problemsOf('clubs-0', { ...content, answers: [...content.answers, A('long', long, 2, { name: full({ en: long }) })] }).join(' ')).toMatch(/longer than the 60 letters/);
    // Every language, for the question and for every answer.
    const { el: _el, ...noGreek } = content.answers[2].name;
    expect(problemsOf('clubs-0', { ...content, answers: content.answers.map((a, i) => (i === 2 ? { ...a, name: noGreek as typeof a.name } : a)) })).toEqual([expect.stringMatching(/^Missing in el \(for example/)]);
    expect(problemsOf('clubs-0', { ...content, question: { en: 'Name clubs of league 0' } })).toEqual([expect.stringMatching(/^Missing in ka, .*the question/)]);
  });

  it('takes a judged answer into the list: a spelling of a stored answer, or a new answer', () => {
    const spelled = mergeAnswer('clubs-0', content, { typed: 'ვარენი', name: 'Varen City', tier: 4 });
    expect(spelled.answers).toHaveLength(clubs.length);
    expect(spelled.answers[1].alt).toEqual(['ვარენი']);
    const added = mergeAnswer('clubs-0', content, { typed: 'brenmor', name: 'Brenmoor FC', tier: 3 });
    expect(added.answers[added.answers.length - 1]).toEqual({ id: 'brenmoor-fc', name: { en: 'Brenmoor FC' }, alt: ['brenmor'], tier: 3 });
    const named = mergeAnswer('clubs-0', content, { typed: 'brenmor', name: 'Brenmoor FC', tier: 3, names: { ka: 'ბრენმური', en: 'x' } });
    expect(named.answers.at(-1)!.name).toEqual({ en: 'Brenmoor FC', ka: 'ბრენმური' });
  });

  it('builds after the last stored day, and never a day that is already over', () => {
    expect(nextBuildDay('2026-12-22', '2026-12-19')).toBe('2026-12-23');
    expect(nextBuildDay('2026-12-22', '2026-12-24')).toBe('2026-12-24');
    expect(nextBuildDay(null, '2026-12-21')).toBe('2026-12-21');
    // Never before the launch (HQ's button and the script alike): nobody would play those questions for rank.
    expect(nextBuildDay(null, '2026-12-01')).toBe('2026-12-21');
    expect(nextBuildDay('2026-12-13', '2026-12-19')).toBe('2026-12-21');
    expect(nextBuildDay(null, '2026-12-20')).toBe('2026-12-21');
    // A launch day leaves the days before it empty; it cannot be an earlier one.
    expect(nextBuildDay(null, '2026-12-20', '2026-12-21')).toBe('2026-12-21');
    expect(() => nextBuildDay('2026-12-22', '2026-12-20', '2026-12-21')).toThrow(/2026-12-23/);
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
