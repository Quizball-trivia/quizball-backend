import { z } from 'zod';
import { rejected } from '../daily/daily.errors.js';
import type { DailyStartContext } from '../daily/daily.service.js';
import { ANSWER_GRACE_MS } from '../wordgame-daily/wordgame-daily.shared.js';
import { answerKey, type Matcher } from './sky-shot.match.js';

/**
 * Sky Shot: seven questions a day, each with many right answers, twenty-five seconds each, one answer per
 * question. Every stored answer of a question has a rarity tier, set when the question was written; the rarer the
 * answer, the more points the kick is worth, and the points are how high the ball flies. A right answer the list does
 * not hold is accepted by the judge (sky-shot.judge.ts) with the tier it gives. A wrong answer blocks the input for a
 * moment. Pure: time comes in as `now` (the database clock).
 */
export const KICKS_PER_DAY = 7;
export const KICK_MS = 25_000;
export const WRONG_LOCK_MS = 1_000;
/** Waiting for the judge is given back to the clock, up to this much a kick: more would be thinking time for free. */
export const GIVE_BACK_MS = 11_000;
/** Points by tier, most obvious first: the answer everyone gives, up to the one almost nobody does. */
export const TIER_POINTS = [10, 30, 60, 85, 100] as const;
export const TIERS = TIER_POINTS.length;
export const MAX_SCORE = KICKS_PER_DAY * TIER_POINTS[TIERS - 1];
/** Rarer answers shown once a kick is over: answers the player can use another day. */
export const RARER_SHOWN = 3;

export const LOCALES = ['en', 'ka', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'] as const;
export type Locale = (typeof LOCALES)[number];
/** What an answer of the question is: it decides how a typed answer is read (a person answers to a surname). */
export const ANSWER_KINDS = ['footballer', 'person', 'club', 'national_team', 'place', 'brand', 'term', 'other'] as const;
export type AnswerKind = (typeof ANSWER_KINDS)[number];
export const isPeople = (kind: AnswerKind): boolean => kind === 'footballer' || kind === 'person';

/** A text in English and, where it is written, in the other languages (English is shown where one is missing). */
const text = (max: number) => {
  const one = z.string().trim().min(1).max(max);
  return z.object({ en: one, ka: one.optional(), es: one.optional(), tr: one.optional(), ru: one.optional(), pt: one.optional(), de: one.optional(), id: one.optional(), ar: one.optional(), it: one.optional(), fr: one.optional(), el: one.optional() }).strict();
};
export type LocalText = z.infer<ReturnType<typeof text>>;
export const textIn = (value: LocalText, locale: string | undefined): string => (locale ? (value as Record<string, string | undefined>)[locale] : undefined) ?? value.en;

export const skyShotAnswerSchema = z.object({
  /** Never with a colon: HQ marks the rows it has not saved yet that way. */
  id: z.string().min(1).max(80).regex(/^[^:]+$/),
  /** The answer as it is shown, per language. */
  name: text(120),
  /** Any other spelling a player may type, in any language or script. */
  alt: z.array(z.string().trim().min(1).max(120)).max(80).default([]),
  /** Rarity, 0 (the answer everyone gives) to 4 (the rarest). */
  tier: z.number().int().min(0).max(TIERS - 1),
}).strict();
export type SkyShotAnswer = z.infer<typeof skyShotAnswerSchema>;

export const skyShotPromptSchema = z.object({
  /** The question's id in the question library (sky_shot_questions). */
  id: z.string().min(1).max(80),
  kind: z.enum(ANSWER_KINDS),
  question: text(240),
  /** In English: exactly what counts as an answer and what does not. The judge and the people checking it read this. */
  rule: z.string().trim().max(1_000).default(''),
  /** The stored answers cannot be every right answer (no finite list exists): the judge decides the ones not stored. */
  open: z.boolean(),
  /** Best known first. */
  answers: z.array(skyShotAnswerSchema).min(3).max(4_000),
}).strict().refine((p) => new Set(p.answers.map((a) => a.id)).size === p.answers.length, 'answer ids must be unique');
export type SkyShotPrompt = z.infer<typeof skyShotPromptSchema>;

export const skyShotPackSchema = z.object({ prompts: z.array(skyShotPromptSchema).length(KICKS_PER_DAY) }).strict();
export type SkyShotPack = z.infer<typeof skyShotPackSchema>;

export type KickEnd = 'found' | 'time';
/**
 * A settled kick: the answer named (null: the clock ran out), its tier, the points and the tenths of a second left.
 * `aid` is the stored answer's id, or "j:<key>" for an answer the judge accepted; `name` is kept only for the latter.
 */
export interface KickResult { aid: string | null; name?: string; tier: number | null; pts: number; left: number }
/** `ask`: it does not say which club is meant, so the player is asked for the full name. */
export interface Feedback { n: number; kind: 'ok' | 'wrong' | 'used' | 'unsure'; text: string; ask?: 'full_name' }

/**
 * sky_shot_runs.state: r = question index; open = its clock is running; dl = the deadline (epoch ms) while open;
 * lock = no answer is judged before this instant; att = answers judged on this question; end = why the kick settled;
 * res = every settled kick (the current one included); lc = the language the run was started in; jg = an answer is
 * with the judge until this instant at the latest: the clock decides nothing before it; jh = since when (the instant the
 * answer was taken in); jp = the part of the hold already put back on the clock (dl, lock and gb include it, so every
 * reader of the deadline sees the same one); ja = answers of this kick sent to the judge; gb = the milliseconds of
 * waiting given back on this kick; ck = answers being looked up while the player plays on (`Check`).
 */
export interface RunState {
  v: 2;
  r: number;
  open: boolean;
  dl: number | null;
  lock: number;
  att: number;
  last: Feedback | null;
  end: KickEnd | null;
  res: KickResult[];
  done: boolean;
  lc?: string;
  jg?: number;
  jh?: number;
  jp?: number;
  ja?: number;
  gb?: number;
  ck?: Check[];
}

/**
 * An answer nobody could settle at once: it is looked up in the background and counts, if right, as it was typed. `k` =
 * the kick, `left` = the tenths of a second that were left, `at` = when it was typed, `st` = what came out (absent: not
 * yet), `pts` = the points it added.
 */
export interface Check { k: number; key: string; text: string; left: number; at: number; st?: 'yes' | 'no' | 'unsure'; pts?: number }
/** A check without a verdict after this long counts as one that could not be settled. */
export const CHECK_LIFE_MS = 10 * 60_000;

export type AnswerResult = 'ok' | 'wrong' | 'unsure' | 'locked' | 'late';

/** What the judge said of a typed answer the stored list did not know. */
export type Verdict =
  | { fits: false; ask?: 'full_name' }
  /** `answer`: the stored answer it turned out to be (typed in a spelling the list lacks); else a new one, with its name and tier. */
  | { fits: true; answer: number | null; name: string; tier: number };
type Fits = Extract<Verdict, { fits: true }>;

export function newState(context?: DailyStartContext): RunState {
  return { v: 2, r: 0, open: false, dl: null, lock: 0, att: 0, last: null, end: null, res: [], done: false, ...(context?.locale ? { lc: context.locale } : {}) };
}

const withoutHold = (s: RunState): RunState => {
  const { jg: _held, jh: _since, jp: _put, ...rest } = s;
  return rest;
};

/** An answer is with the judge at `now`: nothing else may settle the kick, and the day's cutoff waits for it. */
export const pending = (s: RunState, now: number): boolean => s.jg !== undefined && now <= s.jg;

/** This answer of the open kick is being looked up already. */
export const waitsFor = (s: RunState, typed: string): boolean => {
  const key = answerKey(typed);
  return s.open && !!s.ck?.some((c) => c.k === s.r && c.key === key && !c.st);
};

/**
 * What the day's cutoff waits for: an answer with the judge, or one still looked up that would finish the run. Typed in
 * time, it counts from then, so the run keeps its rank until its verdict is in.
 */
export const undecided = (s: RunState, now: number): boolean =>
  pending(s, now) || (s.open && s.r === KICKS_PER_DAY - 1 && !!s.ck?.some((c) => c.k === s.r && !c.st && now - c.at <= CHECK_LIFE_MS));

/** The run as it was before the hold: the time put back for it taken off again. */
export function release(s: RunState): RunState {
  const put = s.jp ?? 0;
  const base = withoutHold(s);
  return put <= 0 || base.dl === null ? base : { ...base, dl: base.dl - put, lock: base.lock ? base.lock - put : 0, gb: Math.max(0, (base.gb ?? 0) - put) };
}

function settle(s: RunState, kick: KickResult): RunState {
  const res = [...s.res, kick];
  return { ...withoutHold(s), open: false, dl: null, lock: 0, end: kick.aid ? 'found' : 'time', res, done: res.length >= KICKS_PER_DAY };
}

/**
 * The run as of `now`: an open clock that ran out (past the network grace) is a kick that never left the ground. While
 * an answer is with the judge the clock decides nothing: the answer arrived in time and its verdict settles the kick.
 * A verdict that never came (the server stopped) keeps the wait it already gave back, and the player may answer again.
 */
export function project(s: RunState, now: number): RunState {
  if (s.jg !== undefined) {
    if (now <= s.jg) return s;
    return project(withoutHold(s), now);
  }
  return s.open && s.dl !== null && now > s.dl + ANSWER_GRACE_MS ? settle(s, { aid: null, tier: null, pts: 0, left: 0 }) : s;
}

/** Opens the next question: the first one, or the one after a settled kick. Its text is shown from here. */
export function next(s: RunState, now: number): RunState {
  if (s.done) throw rejected('run_done');
  if (s.open) throw rejected('kick_open');
  const started = s.end !== null;
  return { ...withoutHold(s), r: started ? s.r + 1 : s.r, open: true, dl: now + KICK_MS, lock: 0, att: 0, ja: 0, gb: 0, last: null, end: null };
}

/**
 * An answer of the open kick goes to the judge at `now`: until `until` the clock waits for the verdict. The wait is put
 * on the clock at once (within GIVE_BACK_MS); the verdict takes back what it did not use (`release`, then `giveBack`).
 * `asked`: a model may be asked (it counts against the kick's checks); otherwise only a stored verdict answers.
 */
export function hold(s: RunState, now: number, until: number, asked: boolean): RunState {
  if (s.done) throw rejected('run_done');
  if (!s.open || s.dl === null) throw rejected('kick_closed');
  const put = Math.max(0, Math.min(until - now, GIVE_BACK_MS - (s.gb ?? 0)));
  return {
    ...s, dl: s.dl + put, lock: s.lock ? s.lock + put : 0, gb: (s.gb ?? 0) + put,
    jg: until, jh: now, jp: put, ja: (s.ja ?? 0) + (asked ? 1 : 0),
  };
}

/**
 * One typed answer against the (already projected) run. The stored list is read first; `verdict` is what the judge
 * said when the list did not know the answer. Absent: nobody was asked, so an unknown answer is wrong. Null: it was
 * asked and could not settle it; on an open question the player is told so and loses no time over it. 'later': it is
 * looked up in the background, and the player plays on. 'which': a doubt, as null, on a part of a club's name.
 */
export function answer(s: RunState, prompt: SkyShotPrompt, matcher: Matcher, typed: string, now: number, verdict?: Verdict | null | 'later' | 'which'): { state: RunState; result: AnswerResult } {
  if (s.done) throw rejected('run_done');
  if (!s.open || s.dl === null) throw rejected('kick_closed');
  if (now < s.lock) return { state: s, result: 'locked' };
  const shown = typed.trim().slice(0, 60);
  // A typo is only a guess (it may name a club or a player the rule excludes): it counts only where no check runs at
  // all. Once the judge is in play its verdict decides, and a doubt (or no room left to ask) never falls back to it.
  const index = verdict === undefined ? matcher.find(typed) : matcher.exact(typed);
  const right: Fits | null = index !== null ? { fits: true, answer: index, name: '', tier: 0 } : verdict && verdict !== 'later' && verdict !== 'which' && verdict.fits ? verdict : null;
  const ask = verdict === 'which' || (verdict && verdict !== 'later' && !verdict.fits && verdict.ask) ? { ask: 'full_name' as const } : {};
  const left = Math.max(0, Math.min(KICK_MS / 100, Math.round((s.dl - now) / 100)));
  if (right) {
    const { kick, name } = kickOf(prompt, right, shown, left, s.lc);
    return { state: { ...settle(s, kick), att: s.att + 1, last: { n: s.att, kind: 'ok', text: name } }, result: 'ok' };
  }
  if (verdict === 'later') {
    const key = answerKey(typed);
    // Typed again while it waits: the first time counts, it had more time left.
    const known = (s.ck ?? []).some((c) => c.k === s.r && c.key === key && !c.st);
    const ck = known ? s.ck : [...(s.ck ?? []).filter((c) => c.k !== s.r || c.key !== key), { k: s.r, key, text: shown, left, at: now }];
    // Said as "could not be confirmed" to a page that does not know checks yet.
    return { state: { ...withoutHold(s), att: s.att + 1, last: { n: s.att, kind: 'unsure', text: shown }, ck }, result: 'unsure' };
  }
  if ((verdict === null || verdict === 'which') && prompt.open) {
    return { state: { ...withoutHold(s), att: s.att + 1, last: { n: s.att, kind: 'unsure', text: shown, ...ask } }, result: 'unsure' };
  }
  return { state: { ...withoutHold(s), att: s.att + 1, lock: now + WRONG_LOCK_MS, last: { n: s.att, kind: 'wrong', text: shown, ...ask } }, result: 'wrong' };
}

/** What a right answer is worth, and its name as the player is shown it. */
function kickOf(prompt: SkyShotPrompt, right: Fits, shown: string, left: number, locale: string | undefined): { kick: KickResult; name: string } {
  const stored = right.answer !== null ? prompt.answers[right.answer] : undefined;
  if (stored) return { kick: { aid: stored.id, tier: stored.tier, pts: TIER_POINTS[stored.tier], left }, name: textIn(stored.name, locale) };
  const name = right.name.trim().slice(0, 120);
  const tier = Math.max(0, Math.min(TIERS - 1, Math.trunc(right.tier)));
  // A judged answer is known by its English name only: typed in another script, it is shown as the player wrote it.
  const spoken = /[^\p{Script=Latin}\P{L}]/u.test(shown) ? shown : name;
  return { kick: { aid: `j:${answerKey(name)}`, name: spoken, tier, pts: TIER_POINTS[tier], left }, name: spoken };
}

/** Whether the kick `k` is still open in the run as stored (its clock may have run out since). */
export const kickOpen = (s: RunState, k: number): boolean => s.open && s.r === k;

/**
 * The verdict on an answer that was looked up while the player played on (null: nobody could settle it). A right one is
 * worth what it would have been when it was typed: on an open kick, on one lost to the clock, and on one an easier answer
 * settled meanwhile (it was typed before that one, so the better of the two counts; points are never taken away). "pts" of
 * the check is what it added. The same state comes back when nothing waits for this verdict.
 */
export function confirm(s: RunState, k: number, key: string, prompt: SkyShotPrompt, verdict: Verdict | null): RunState {
  const waits = s.ck?.find((c) => c.k === k && c.key === key && !c.st);
  if (!waits) return s;
  const out = (st: NonNullable<Check['st']>, pts?: number) => s.ck!.map((c) => (c === waits ? { ...c, st, ...(pts ? { pts } : {}) } : c));
  if (!verdict?.fits) return { ...s, ck: out(verdict ? 'no' : 'unsure') };
  const { kick, name } = kickOf(prompt, verdict, waits.text, waits.left, s.lc);
  const last: Feedback = { n: s.att, kind: 'ok', text: name };
  if (kickOpen(s, k)) return { ...settle(s, kick), att: s.att + 1, last, ck: out('yes', kick.pts) };
  const had = s.res[k]?.pts ?? 0;
  if (!s.res[k] || (s.res[k].aid !== null && kick.pts <= had)) return { ...s, ck: out('yes') };
  const now = s.r === k ? { end: 'found' as const, last } : {};
  return { ...s, ...now, res: s.res.map((each, i) => (i === k ? kick : each)), ck: out('yes', kick.pts - had) };
}

/** The kick goes on after `waited` ms with the judge: the clock (and a wrong answer's block) starts again from there. */
export function giveBack(s: RunState, waited: number): RunState {
  if (!s.open || s.dl === null) return s;
  const given = Math.min(Math.max(0, Math.round(waited)), GIVE_BACK_MS - (s.gb ?? 0));
  return given <= 0 ? s : { ...s, dl: s.dl + given, lock: s.lock ? s.lock + given : 0, gb: (s.gb ?? 0) + given };
}

/** A correction moves an unfinished run onto new content from scratch (the kit also unranks it). */
export const rebase = (s: RunState): RunState => ({ ...newState(), ...(s.lc ? { lc: s.lc } : {}) });

/** When `project` settled the kick by time: the instant its clock (with the grace) ran out. A hold's time is already in `dl`. */
export const settledAt = (stored: RunState, projected: RunState): number | null =>
  (stored.open && !projected.open && stored.dl !== null ? stored.dl + ANSWER_GRACE_MS : null);

export const score = (s: RunState): number => s.res.reduce((sum, kick) => sum + kick.pts, 0);
/** Tenths of a second left over the kicks that scored: the board's tie-break (faster ranks higher). */
export const speed = (s: RunState): number => s.res.reduce((sum, kick) => sum + (kick.aid !== null ? kick.left : 0), 0);

export interface PromptView { kind: AnswerKind; question: LocalText; open: boolean }
const promptView = (prompt: SkyShotPrompt): PromptView => ({ kind: prompt.kind, question: prompt.question, open: prompt.open });

export interface PublicKick {
  prompt: PromptView | null;
  found: string | null;
  tier: number | null;
  points: number;
  /** Stored answers the question has (an open question has more than are stored). */
  total: number | null;
  /** The answer most players would give (the best known one), unless it is the one found. */
  obvious: string | null;
  /**
   * Up to RARER_SHOWN answers of the rarest tier, best known first: what a 100-point kick looks like. Null for everyone
   * while the day is open, a finished ranked run included: a second account could play the same questions with them.
   */
  rarest: string[] | null;
}

/** The first stored answers of the question's rarest tier (never the one found). */
export function rarestOf(prompt: SkyShotPrompt, found: string | null, limit: number = RARER_SHOWN): SkyShotAnswer[] {
  const top = prompt.answers.reduce((max, a) => Math.max(max, a.tier), 0);
  return top === 0 ? [] : prompt.answers.filter((a) => a.tier === top && a.id !== found).slice(0, limit);
}

/** The best known stored answer: the first of the lowest tier. */
export function obviousOf(prompt: SkyShotPrompt): SkyShotAnswer {
  return prompt.answers.reduce((best, a) => (a.tier < best.tier ? a : best), prompt.answers[0]);
}

export interface PublicRunState {
  day: string;
  kick: number;
  totalKicks: number;
  kickMs: number;
  tierPoints: readonly number[];
  maxScore: number;
  /** The question on screen: only once it was opened. */
  prompt: PromptView | null;
  open: boolean;
  /** ISO; the web counts down against `serverNow`. */
  deadline: string | null;
  lockedUntil: string | null;
  /** An answer is being checked, until this instant at the latest: read the run again then (a reload in the middle of a check). */
  checkingUntil: string | null;
  serverNow: string;
  attempt: number;
  last: Feedback | null;
  /** Answers looked up while the player plays on; `points`: what a right one added (0: the kick had as many already). */
  checks: Array<{ kick: number; text: string; status: 'waiting' | 'yes' | 'no' | 'unsure'; points: number }>;
  settled: (PublicKick & { reason: KickEnd }) | null;
  results: PublicKick[];
  done: boolean;
  score: number;
  ranked: boolean;
  rank?: number;
}

/** What the player sees; `s` must already be projected to `now`. `prompts` is null on other content (a corrected day). */
export function publicState(
  s: RunState, day: string, prompts: readonly SkyShotPrompt[] | null, now: number, extra: { ranked: boolean; disclose: boolean; rank?: number }, locale: string | undefined = s.lc,
): PublicRunState {
  // `kick` is a settled kick (res only ever holds those), so its question's answers may be shown to this run.
  const kickView = (kick: KickResult, index: number): PublicKick => {
    const prompt = prompts?.[index] ?? null;
    const stored = kick.aid && prompt ? prompt.answers.find((a) => a.id === kick.aid) ?? null : null;
    const obvious = prompt ? obviousOf(prompt) : null;
    return {
      prompt: prompt ? promptView(prompt) : null,
      found: stored ? textIn(stored.name, locale) : kick.name ?? null,
      tier: kick.tier,
      points: kick.pts,
      total: prompt ? prompt.answers.length : null,
      obvious: obvious && obvious.id !== kick.aid ? textIn(obvious.name, locale) : null,
      rarest: prompt && extra.disclose ? rarestOf(prompt, kick.aid).map((a) => textIn(a.name, locale)) : null,
    };
  };
  const current = prompts?.[s.r] ?? null;
  const started = s.open || s.end !== null;
  return {
    day,
    kick: s.r,
    totalKicks: KICKS_PER_DAY,
    kickMs: KICK_MS,
    tierPoints: TIER_POINTS,
    maxScore: MAX_SCORE,
    prompt: started && current ? promptView(current) : null,
    open: s.open,
    deadline: s.open && s.dl !== null ? new Date(s.dl).toISOString() : null,
    lockedUntil: s.open && s.lock > now ? new Date(s.lock).toISOString() : null,
    checkingUntil: s.open && s.jg !== undefined && now <= s.jg ? new Date(s.jg).toISOString() : null,
    serverNow: new Date(now).toISOString(),
    attempt: s.att,
    last: s.last,
    checks: (s.ck ?? []).map((c) => ({ kick: c.k, text: c.text, status: c.st ?? (now - c.at > CHECK_LIFE_MS ? 'unsure' : 'waiting'), points: c.pts ?? 0 })),
    settled: s.end ? { ...kickView(s.res[s.res.length - 1], s.r), reason: s.end } : null,
    results: s.res.map(kickView),
    done: s.done,
    score: score(s),
    ranked: extra.ranked,
    ...(extra.rank !== undefined ? { rank: extra.rank } : {}),
  };
}

/** A closed day for review: every question with its obvious answer and a few of its rarest. */
export function reviewOf(prompts: readonly SkyShotPrompt[], locale?: string): PublicKick[] {
  const blank: RunState = { ...newState(), res: prompts.map(() => ({ aid: null, tier: null, pts: 0, left: 0 })), done: true };
  return publicState(blank, '', prompts, 0, { ranked: false, disclose: true }, locale).results;
}
