import { z } from 'zod';
import { rejected } from '../daily/daily.errors.js';
import type { DailyStartContext } from '../daily/daily.service.js';
import type { ChainAlphabet } from '../footballers/footballers.overlay.js';
import type { Universe } from '../footballers/footballers.universe.js';
import { ANSWER_GRACE_MS } from '../wordgame-daily/wordgame-daily.shared.js';

/**
 * Sky Shot: seven prompts a day ("name a footballer who played for …"), twenty-five seconds each, one answer per
 * prompt. Every accepted footballer of a prompt has a rarity tier, set when the day was built; the rarer the answer,
 * the more points the kick is worth, and the points are how high the ball flies. A wrong answer blocks the input for
 * a moment; a footballer scores once per run. Pure: time comes in as `now` (the database clock).
 */
export const KICKS_PER_DAY = 7;
export const KICK_MS = 25_000;
export const WRONG_LOCK_MS = 1_000;
/** Points by tier, most obvious first: the answer everyone gives, up to the one almost nobody does. */
export const TIER_POINTS = [10, 30, 60, 85, 100] as const;
export const TIERS = TIER_POINTS.length;
export const MAX_SCORE = KICKS_PER_DAY * TIER_POINTS[TIERS - 1];
/** Rarer footballers shown once a kick is over: answers the player can use another day. */
export const RARER_SHOWN = 3;

export const PROMPT_FAMILIES = ['club', 'country', 'league', 'manager', 'teammate', 'trophy_award', 'wildcard'] as const;
export type PromptFamily = (typeof PROMPT_FAMILIES)[number];

const labelSchema = z.object({
  en: z.string().min(1).max(120),
  ka: z.string().min(1).max(120).optional(), es: z.string().min(1).max(120).optional(), tr: z.string().min(1).max(120).optional(),
  ru: z.string().min(1).max(120).optional(), pt: z.string().min(1).max(120).optional(), de: z.string().min(1).max(120).optional(),
  fr: z.string().min(1).max(120).optional(), el: z.string().min(1).max(120).optional(),
}).strict();

export const skyShotPromptSchema = z.object({
  /** The fact set the prompt asks for (a football-grid criterion definition key). */
  id: z.string().min(1).max(160),
  family: z.enum(PROMPT_FAMILIES),
  /** What the fact set is called (a club, a country, "Premier League winner"); the web builds the question around it. */
  label: labelSchema,
  /** Footballer ids of the day's release, best known first. */
  accepted: z.array(z.string().min(1).max(64)).min(20).max(1_000),
  /** One digit per accepted footballer: their rarity tier, 0 (obvious) to 4 (rarest). */
  tiers: z.string().regex(/^[0-4]+$/),
}).strict().refine((p) => p.tiers.length === p.accepted.length, 'tiers must match accepted');
export type SkyShotPrompt = z.infer<typeof skyShotPromptSchema>;

export const skyShotPackSchema = z.object({ release: z.string().min(3).max(40), prompts: z.array(skyShotPromptSchema).length(KICKS_PER_DAY) }).strict();
export type SkyShotPack = z.infer<typeof skyShotPackSchema>;

export type KickEnd = 'found' | 'time';
/** A settled kick: the footballer named (null: the clock ran out), their tier, the points and the tenths of a second left. */
export interface KickResult { pid: string | null; tier: number | null; pts: number; left: number }
export interface Feedback { n: number; kind: 'ok' | 'wrong' | 'used'; text: string }

/**
 * sky_shot_runs.state: r = prompt index; open = its clock is running; dl = the deadline (epoch ms) while open;
 * lock = no answer is judged before this instant; att = answers judged on this prompt; end = why the kick settled;
 * res = every settled kick (the current one included).
 */
export interface RunState {
  v: 1;
  r: number;
  open: boolean;
  dl: number | null;
  lock: number;
  att: number;
  last: Feedback | null;
  end: KickEnd | null;
  res: KickResult[];
  done: boolean;
  /** The Russian names version frozen at start: a name typed in Cyrillic is read with it. */
  ov?: string;
  /** Started in Russian: footballers are shown under their Russian names. */
  ru?: true;
  /** The Greek names version frozen at start: a name typed in Greek is read with it. */
  oe?: string;
  /** Started in Greek: footballers are shown under their Greek names. */
  gr?: true;
}

export const alphabetOf = (s: Pick<RunState, 'ru' | 'gr'>): ChainAlphabet => (s.ru ? 'cyrillic' : s.gr ? 'greek' : 'latin');

export type AnswerResult = 'ok' | 'wrong' | 'used' | 'locked' | 'late';

export function newState(context?: DailyStartContext): RunState {
  const ov = context?.russianVersion ?? undefined;
  const oe = context?.greekVersion ?? undefined;
  return {
    v: 1, r: 0, open: false, dl: null, lock: 0, att: 0, last: null, end: null, res: [], done: false,
    ...(ov ? { ov } : {}), ...(ov && context?.locale === 'ru' ? { ru: true as const } : {}),
    ...(oe ? { oe } : {}), ...(oe && context?.locale === 'el' ? { gr: true as const } : {}),
  };
}

function settle(s: RunState, kick: KickResult): RunState {
  const res = [...s.res, kick];
  return { ...s, open: false, dl: null, lock: 0, end: kick.pid ? 'found' : 'time', res, done: res.length >= KICKS_PER_DAY };
}

/** The run as of `now`: an open clock that ran out (past the network grace) is a kick that never left the ground. */
export function project(s: RunState, now: number): RunState {
  return s.open && s.dl !== null && now > s.dl + ANSWER_GRACE_MS ? settle(s, { pid: null, tier: null, pts: 0, left: 0 }) : s;
}

/** Opens the next prompt: the first one, or the one after a settled kick. Its text is shown from here. */
export function next(s: RunState, now: number): RunState {
  if (s.done) throw rejected('run_done');
  if (s.open) throw rejected('kick_open');
  const started = s.end !== null;
  return { ...s, r: started ? s.r + 1 : s.r, open: true, dl: now + KICK_MS, lock: 0, att: 0, last: null, end: null };
}

/** The tier of an accepted footballer of the prompt; null when the prompt does not accept them. */
export function tierOf(prompt: SkyShotPrompt, pid: string): number | null {
  const at = prompt.accepted.indexOf(pid);
  return at === -1 ? null : Number(prompt.tiers[at]);
}

/** One typed answer against the (already projected) run. */
export function answer(s: RunState, prompt: SkyShotPrompt, universe: Universe, text: string, now: number): { state: RunState; result: AnswerResult } {
  if (s.done) throw rejected('run_done');
  if (!s.open || s.dl === null) throw rejected('kick_closed');
  if (now < s.lock) return { state: s, result: 'locked' };
  const shown = text.trim().slice(0, 60);
  const miss = (kind: 'wrong' | 'used'): { state: RunState; result: AnswerResult } =>
    ({ state: { ...s, att: s.att + 1, lock: now + WRONG_LOCK_MS, last: { n: s.att, kind, text: shown } }, result: kind });
  const pid = universe.pickAmong(text, prompt.accepted);
  const tier = pid === null ? null : tierOf(prompt, pid);
  if (pid === null || tier === null) return miss('wrong');
  // One footballer, one kick: a star who fits two of the day's prompts is not a free second answer.
  if (s.res.some((kick) => kick.pid === pid)) return miss('used');
  const left = Math.max(0, Math.min(KICK_MS / 100, Math.round((s.dl - now) / 100)));
  const kick: KickResult = { pid, tier, pts: TIER_POINTS[tier], left };
  return { state: { ...settle(s, kick), att: s.att + 1, last: { n: s.att, kind: 'ok', text: universe.player(pid)?.name ?? shown } }, result: 'ok' };
}

/** A correction moves an unfinished run onto new content from scratch (the kit also unranks it). */
export const rebase = (s: RunState): RunState => ({
  ...newState(), ...(s.ov ? { ov: s.ov } : {}), ...(s.ru ? { ru: s.ru } : {}), ...(s.oe ? { oe: s.oe } : {}), ...(s.gr ? { gr: s.gr } : {}),
});

/** When `project` settled the kick by time: the instant its clock (with the grace) ran out. */
export const settledAt = (stored: RunState, projected: RunState): number | null =>
  (stored.open && !projected.open && stored.dl !== null ? stored.dl + ANSWER_GRACE_MS : null);

export const score = (s: RunState): number => s.res.reduce((sum, kick) => sum + kick.pts, 0);
/** Tenths of a second left over the kicks that scored: the board's tie-break (faster ranks higher). */
export const speed = (s: RunState): number => s.res.reduce((sum, kick) => sum + (kick.pid !== null ? kick.left : 0), 0);

export interface PromptView { family: PromptFamily; label: SkyShotPrompt['label'] }
const promptView = (prompt: SkyShotPrompt): PromptView => ({ family: prompt.family, label: prompt.label });

export interface PublicKick {
  prompt: PromptView | null;
  found: string | null;
  tier: number | null;
  points: number;
  /** Valid answers the prompt has. */
  total: number | null;
  /** The answer most players would give (the best known one), unless it is the one found. */
  obvious: string | null;
  /** Up to RARER_SHOWN footballers of the rarest tier, best known first: what a 100-point kick looks like. */
  rarest: string[] | null;
}

/** The best-known footballers of the prompt's rarest tier that the release can name (never the one found). */
export function rarestOf(prompt: SkyShotPrompt, found: string | null, universe: Universe, limit: number = RARER_SHOWN): string[] {
  const top = String(TIERS - 1);
  const picked: string[] = [];
  // `accepted` is best known first, so the first hits are the most recognisable rare answers.
  for (let i = 0; i < prompt.accepted.length && picked.length < limit; i += 1) {
    const pid = prompt.accepted[i];
    if (prompt.tiers[i] === top && pid !== found && universe.player(pid)) picked.push(pid);
  }
  return picked;
}

export interface PublicRunState {
  day: string;
  kick: number;
  totalKicks: number;
  kickMs: number;
  tierPoints: readonly number[];
  maxScore: number;
  /** The prompt on screen: only once it was opened. */
  prompt: PromptView | null;
  open: boolean;
  /** ISO; the web counts down against `serverNow`. */
  deadline: string | null;
  lockedUntil: string | null;
  serverNow: string;
  attempt: number;
  last: Feedback | null;
  settled: (PublicKick & { reason: KickEnd }) | null;
  results: PublicKick[];
  done: boolean;
  score: number;
  ranked: boolean;
  rank?: number;
}

/** What the player sees; `s` must already be projected to `now`. `prompts` is null on other content (a corrected day). */
export function publicState(
  s: RunState, day: string, prompts: readonly SkyShotPrompt[] | null, universe: Universe | null, now: number, extra: { ranked: boolean; disclose: boolean; rank?: number },
): PublicRunState {
  const nameOf = (pid: string | null) => (pid && universe ? universe.player(pid)?.name ?? null : null);
  const names = (pids: string[]) => pids.map(nameOf).filter((name): name is string => name !== null);
  // `kick` is a settled kick (res only ever holds those), so its prompt's answers may be shown to this run.
  const kickView = (kick: KickResult, index: number): PublicKick => {
    const prompt = prompts?.[index] ?? null;
    const first = prompt?.accepted[0] ?? null;
    return {
      prompt: prompt ? promptView(prompt) : null,
      found: nameOf(kick.pid),
      tier: kick.tier,
      points: kick.pts,
      total: prompt ? prompt.accepted.length : null,
      obvious: first !== kick.pid ? nameOf(first) : null,
      rarest: prompt && universe ? names(rarestOf(prompt, kick.pid, universe)) : null,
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
    serverNow: new Date(now).toISOString(),
    attempt: s.att,
    last: s.last,
    settled: s.end ? { ...kickView(s.res[s.res.length - 1], s.r), reason: s.end } : null,
    results: s.res.map(kickView),
    done: s.done,
    score: score(s),
    ranked: extra.ranked,
    ...(extra.rank !== undefined ? { rank: extra.rank } : {}),
  };
}

/** A closed day for review: every prompt with its obvious answer and a few of its rarest. */
export function reviewOf(prompts: readonly SkyShotPrompt[], universe: Universe): PublicKick[] {
  const blank: RunState = { ...newState(), res: prompts.map(() => ({ pid: null, tier: null, pts: 0, left: 0 })), done: true };
  return publicState(blank, '', prompts, universe, 0, { ranked: false, disclose: true }).results;
}
