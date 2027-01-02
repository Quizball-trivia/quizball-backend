import { setImmediate as yieldToGames } from 'node:timers/promises';
import { logger } from '../../core/logger.js';
import type { sql } from '../../db/index.js';
import { addDays, dayNumber } from '../minuto/minuto.days.js';
import { checkGoal, MINUTO_CONTENT_LOCK, parseDayFile, publishedKeys, seedDaysWithin } from '../minuto/minuto.seed.js';
import { asciiDigits, goalSchema, nameProblem, namesMinuteValue, scorerInLatin, type MinutoGoal } from '../minuto/minuto.goal.js';

export { nameProblem, namesMinuteValue };
import { normalizeAnswer } from '../pistas/pistas.normalize.js';
import { BROKEN_NOTE, brokenNote, brokenTexts } from '../questions/broken-words.js';

// The Day Builder for Minuto ("What Minute?"): a day is ten famous goals and the player guesses the minute of each.
// A round here is one goal. No agent writes a goal: each comes from harness.minuto_candidates (goals two sources
// already agree on, loaded from the private content store). Agents pick which candidates to use, the Fact Checker
// finds the minute on the official match centre without being shown ours, and the Localizer adds the names in the
// other languages. This file puts ready goals together into the next day, through the game's own seed. The goal and
// its minute are always taken from the candidate table, never from what an agent saved: from a round only the added
// names are used.

type Db = typeof sql;
export type Difficulty = 'easy' | 'medium' | 'hard';
const DIFFICULTIES: readonly Difficulty[] = ['easy', 'medium', 'hard'];

/** The difficulty of each of a day's ten goals, in order (easy first, as every stored day). Owner, 2026-11-30: 4/4/2. */
export const MINUTO_PATTERN: readonly Difficulty[] = ['easy', 'easy', 'easy', 'easy', 'medium', 'medium', 'medium', 'medium', 'hard', 'hard'];
export const MINUTO_PER_DAY: Record<Difficulty, number> = { easy: 4, medium: 4, hard: 2 };
/** A day takes at most this many goals of one competition. */
const SAME_COMPETITION_MAX = 5;

/** The languages a goal's names are added in by the Localizer; es, en, ka and tr come with the candidate. */
export const ADDED_LOCALES = ['ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'] as const;
const NAME_MAX = 80;
type Named = 'home' | 'away' | 'scorer';
const NAMED: readonly Named[] = ['home', 'away', 'scorer'];

/**
 * What the Fact Checker found on the official match record (saved as the round's `checked.official`): the whole
 * verdict, so the backend checks it again against the candidate before any seed writes.
 */
export interface OfficialMinute {
  minute: { base: number; added: number };
  source: string;
  scorer: string;
  own_goal: boolean;
  penalty: boolean;
  /** The final score on the record (after extra time, without a shootout), and the score right after the goal. */
  score: [number, number];
  scoreAfter: [number, number];
}

/** The numbers written in a text, in any script's digits. */
const numbersIn = (text: string) => asciiDigits(text).match(/\d+/g) ?? [];

/** Pure: whether two ways of writing a scorer's name are one person (see sameScorer in the agents' days-minuto.ts). */
export function sameScorer(ours: string, theirs: string): boolean {
  const a = normalizeAnswer(ours).split(' ').filter(Boolean);
  const b = normalizeAnswer(theirs).split(' ').filter(Boolean);
  if (!a.some((w) => w.length > 1) || !b.some((w) => w.length > 1)) return false;
  if (a.join(' ') === b.join(' ')) return true;
  // The surname: the last word of one name is a word of the other.
  const surnames: Array<[number, number]> = [];
  b.forEach((w, j) => { if (a[a.length - 1]!.length > 1 && w === a[a.length - 1]) surnames.push([a.length - 1, j]); });
  a.forEach((w, i) => { if (b[b.length - 1]!.length > 1 && w === b[b.length - 1]) surnames.push([i, b.length - 1]); });
  if (surnames.length === 0) return false;
  // One word on the record (a surname only, as official records often give it) must be our surname, never our first
  // name ("Darro" alone is not "Darro Vesk").
  if (b.length < 2) return b[0] === a[a.length - 1];
  if (a.length < 2) return true;
  // The first name is separate evidence: it may not lean on the word that matched as the surname. An initial agrees only
  // with the other first name that starts with it; a full first name may stand anywhere else in the other name.
  return surnames.some(([si, sj]) => {
    const [x, y] = [a[0]!, b[0]!];
    if (si !== 0 && sj !== 0 && (x.startsWith(y) || y.startsWith(x))) return true;
    if (sj !== 0 && y.length > 1 && a.some((w, i) => i !== si && w === y)) return true;
    return si !== 0 && x.length > 1 && b.some((w, j) => j !== sj && w === x);
  });
}

/** The organisers whose pages count as the official record, by competition (see officialPage in the agents' code). */
const OFFICIAL_HOSTS: Record<string, string[]> = {
  CL: ['uefa.com'], EL: ['uefa.com'], USC: ['uefa.com'], EURO: ['uefa.com'],
  FIWC: ['fifa.com', 'fifa.org'], KLUB: ['fifa.com', 'fifa.org'],
  COPA: ['conmebol.com', 'copaamerica.com', 'api.fifa.com'], CLI: ['conmebol.com', 'api.fifa.com'],
};

/**
 * Pure: whether `page` is one match's own record on the competition organiser's site (or an archived copy of one): a
 * match page, feed or timeline that names the match by its id, or a match report PDF. An organiser's home page, a
 * competition page or a news article is not a match record.
 */
export function officialRecord(page: string, comp: string): boolean {
  const parse = (s: string) => {
    try {
      return new URL(s);
    } catch {
      return null;
    }
  };
  let url = parse(page);
  if (!url || url.protocol !== 'https:') return false;
  if (url.hostname === 'web.archive.org') {
    const inner = /^\/web\/[0-9a-z_*]+\/(https?:\/\/\S+)$/i.exec(url.pathname + url.search)?.[1];
    url = inner ? parse(inner) : null;
    if (!url) return false;
  }
  const hosts = OFFICIAL_HOSTS[comp] ?? [];
  if (!hosts.some((h) => url!.hostname === h || url!.hostname.endsWith(`.${h}`))) return false;
  const path = url.pathname.toLowerCase();
  // A match report PDF (not any PDF: "rules.pdf" or "annual-report.pdf" is no record of a match): named for the match, or by the match's
  // id (UEFA files its reports as /newsfiles/<comp>/<year>/<match id>_FR.pdf).
  // The file's own name, not its folders ("/matches/rules.pdf" is still the rules).
  if (/\.pdf$/.test(path)) {
    const file = path.slice(path.lastIndexOf('/') + 1);
    return /match|partido|informe/.test(file) || /^\d{5,}(_[a-z]{2})?\.pdf$/.test(file);
  }
  // A match page, feed or timeline, with the match's id in the address itself (or as matchId=).
  return /(^|[/-])(match|matches|match-centre|partido|partidos|live|timelines)([/-]|$)/.test(path)
    && (/\d{5,}/.test(path) || /[?&]matchid=\d{5,}(&|$)/i.test(url.search));
}

export interface GoalRow {
  id: string;
  number: number;
  difficulty: Difficulty;
  subject_key: string;
  checked: unknown;
  localized: unknown;
}

const sameMinute = (a: { base?: unknown; added?: unknown } | null | undefined, b: { base: number; added: number }) =>
  Boolean(a) && a!.base === b.base && a!.added === b.added;

/**
 * Pure: the goal a ready round stands for, as the game stores it, or the reason it cannot be used. `candidate` is the
 * stored candidate (the truth for every field, the minute included); the round adds only the names in ADDED_LOCALES.
 * The checked round must be about the same goal, and its official minute must be the candidate's.
 */
export function minutoGoal(candidate: unknown, checked: unknown, localized: unknown): { ok: true; goal: MinutoGoal } | { ok: false; why: string } {
  const fail = (why: string) => ({ ok: false as const, why });
  const base = checkGoal(candidate);
  if ('reason' in base) return fail(`its candidate is no longer a valid goal (${base.reason})`);
  const goal = base.goal;
  const c = (checked ?? {}) as { goal?: { id?: unknown; fingerprint?: unknown; minute?: { base?: unknown; added?: unknown } }; official?: Partial<Record<keyof OfficialMinute, unknown>> };
  if (!c.goal || c.goal.id !== goal.id || c.goal.fingerprint !== goal.fingerprint) return fail('the checked goal is not its candidate');
  // The verdict was given about the match as the candidate described it then: if the candidate's facts changed since,
  // the verdict is about another match and does not count.
  // The scorer's Georgian name says nothing about the match, and its letters may be mended after the check.
  const names = (n: Record<string, unknown> | undefined, locales = ['es', 'en', 'ka', 'tr']) => locales.map((l) => n?.[l]);
  const facts = (g: Record<string, any>) => JSON.stringify([g.comp, g.year, g.date, g.stage, g.group, g.leg, names(g.home?.name), names(g.away?.name), g.side, names(g.scorer?.name, ['es', 'en', 'tr']), g.score, g.scoreAfter, g.penalty, g.aet, g.pens]);
  if (facts(c.goal as Record<string, any>) !== facts(goal as unknown as Record<string, any>)) return fail('the candidate changed after its check');
  if (!sameMinute(c.goal.minute as never, goal.minute)) return fail('the checked minute is not the candidate\'s');
  // The whole verdict, checked again here against the candidate: the worker's check is not taken on trust.
  const o = c.official;
  const pair = (v: unknown, want: readonly number[]) => Array.isArray(v) && v.length === 2 && v[0] === want[0] && v[1] === want[1];
  if (!o || !sameMinute(o.minute as never, goal.minute)) return fail('no official minute equal to the candidate\'s was recorded');
  if (typeof o.source !== 'string' || !officialRecord(o.source, goal.comp)) return fail('the official minute is not from the organiser\'s record of this match');
  if (o.own_goal !== false) return fail('the official record does not say it is not an own goal');
  if (o.penalty !== goal.penalty) return fail('the official record differs on whether it was a penalty');
  if (typeof o.scorer !== 'string' || !sameScorer(goal.scorer.name.en, o.scorer)) return fail('the official record credits another scorer');
  if (!pair(o.score, goal.score) || !pair(o.scoreAfter, goal.scoreAfter)) return fail('the official record has another score');
  const l = (localized ?? {}) as Partial<Record<Named, Record<string, unknown>>>;
  const named = { home: { ...goal.home.name }, away: { ...goal.away.name }, scorer: { ...goal.scorer.name } };
  // The candidate's own names too, in every language, just before publication: none may show a page or the answer.
  for (const who of NAMED) {
    for (const text of Object.values(named[who])) {
      if (typeof text === 'string' && (nameProblem(text) || namesMinuteValue(text, goal.minute))) return fail(`the ${who === 'scorer' ? 'scorer' : `${who} team`} name of its candidate is not a plain name`);
    }
  }
  for (const who of NAMED) {
    const label = who === 'scorer' ? 'scorer' : `${who} team`;
    const own = new Set(Object.values(named[who]).flatMap((n) => (typeof n === 'string' ? numbersIn(n) : [])));
    for (const locale of ADDED_LOCALES) {
      const raw = l[who]?.[locale];
      const text = typeof raw === 'string' ? raw.trim() : '';
      if (!text || text.length > NAME_MAX) return fail(`the ${label} has no name in ${locale}, or one too long`);
      if (nameProblem(text)) return fail(`the ${label} name in ${locale} is not a plain name (${nameProblem(text)})`);
      // A translated name carries no number the name itself does not have ("Schalke 04" keeps its 04).
      if (numbersIn(text).some((n) => !own.has(n))) return fail(`the ${label} name in ${locale} has a number that is not in the name`);
      named[who][locale] = text;
    }
  }
  const merged = { ...goal, home: { ...goal.home, name: named.home }, away: { ...goal.away, name: named.away }, scorer: { ...goal.scorer, name: named.scorer } };
  const latin = scorerInLatin(merged.scorer.name);
  if (latin.length > 0) return fail(`the scorer stands in Latin letters in ${latin.join(', ')}`);
  const broken = brokenTexts(merged)[0];
  if (broken) return fail(`${broken.path} is ${brokenNote(broken.words)}`);
  // The seed's own check: the schema, and no public text that names the minute (a translated name could).
  const made = checkGoal(merged);
  if ('reason' in made) return fail(`the game's checks refused it: ${made.reason}`);
  return { ok: true, goal: made.goal };
}

/** `age`: the goal's place among the ready ones, oldest first. */
export type GoalCandidate = { row: GoalRow; goal: MinutoGoal; age: number };

const matchOf = (g: MinutoGoal) => `${g.date}|${normalizeAnswer(g.home.name.en)}|${normalizeAnswer(g.away.name.en)}`;
const scorerOf = (g: MinutoGoal) => normalizeAnswer(g.scorer.name.en);
// The day search compares goals millions of times: each goal's match and scorer keys are worked out once.
const keyCache = new WeakMap<MinutoGoal, { m: string; s: string }>();
const keysOf = (g: MinutoGoal) => {
  let k = keyCache.get(g);
  if (!k) keyCache.set(g, (k = { m: matchOf(g), s: scorerOf(g) }));
  return k;
};
const clash = (a: MinutoGoal, b: MinutoGoal) => {
  const [x, y] = [keysOf(a), keysOf(b)];
  return x.m === y.m || x.s === y.s;
};

/**
 * Pure: the next day from the ready goals, `usable` (by difficulty, oldest first), exactly.
 *
 * Hard rules: 4 easy, 4 medium, 2 hard places; no goal twice; no two goals from one match or by one scorer; with
 * `substitute` (owner, 2026-11-30: once easy has run out) medium goals may take easy places, and the fewest such
 * substitutes win. For s = 0, 1, ... the day needs 4 - s easy, 4 + s medium and 2 hard goals; the oldest s of the medium
 * goals fill the last easy places (a display choice).
 *
 * How: the two difficulties with the fewest combinations are enumerated (clash-free combinations, oldest first); for each
 * pair, the third is decided exactly by a maximum bipartite matching (a goal is an edge from its scorer to its match,
 * and goals that share neither are a matching). The work is bounded by the list sizes alone (at most ~1e5 pairs at 40
 * goals), so there is no step limit and no "don't know": null means no day exists under the hard rules.
 *
 * `anyDay`: whether a day exists is all that is asked (the CMS status, a release): the first day found is returned.
 * `deadlineMs` (default SEARCH_DEADLINE_MS): past it, with no day found, the answer is `undecided` (a day already found
 * is returned: only the preference scan is cut short).
 *
 * Preference (never at the cost of a day or of a substitute): at most 5 goals of one competition. At the smallest s,
 * the first day found is kept; the same enumeration goes on for one that meets the preference (the matching tries
 * goals of competitions with room first), and that one is returned if found.
 */
export function findMinutoDay(
  usable: ReadonlyMap<Difficulty, readonly GoalCandidate[]>, substitute: boolean, opts: { anyDay?: boolean; deadlineMs?: number } = {},
): { picks: GoalCandidate[] | null; substituted: number; undecided?: true } {
  // A wall-clock deadline over all the work of the call (owner, 2026-12-02): past it, with no day found yet, the answer
  // is "undecided" (adversarial queues of densely clashing goals only; ordinary queues decide in milliseconds).
  const work = { until: Date.now() + (opts.deadlineMs ?? SEARCH_DEADLINE_MS), steps: 0 };
  for (let s = 0; s <= (substitute ? MINUTO_PER_DAY.easy : 0); s++) {
    const quota: Record<Difficulty, number> = { easy: MINUTO_PER_DAY.easy - s, medium: MINUTO_PER_DAY.medium + s, hard: MINUTO_PER_DAY.hard };
    const day = dayAt(usable, quota, opts.anyDay === true, work);
    if (day === UNDECIDED) return { picks: null, substituted: 0, undecided: true };
    if (!day) continue;
    // The day's order: easy goals, then the medium goals oldest first (the first s take the easy places), then hard.
    const byAge = (x: GoalCandidate, y: GoalCandidate) => x.age - y.age;
    const picks = [...day.easy.sort(byAge), ...day.medium.sort(byAge), ...day.hard.sort(byAge)];
    return { picks, substituted: s };
  }
  return { picks: null, substituted: 0 };
}

/**
 * The competition preference's scan is bounded: once a day is found, at most this many more pairs of combinations are
 * tried for one with at most 5 goals of a competition; then the day found first is the day. Whether a day exists, and
 * the fewest substitutes, are always decided over every ready goal (exact); only the preference is best effort.
 */
export const PREFERENCE_PAIRS = 20_000;

const binomial = (n: number, k: number) => {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
  return Math.round(r);
};

const UNDECIDED = Symbol('undecided');

/**
 * The wall-clock bound on one search (every caller: the build's plan, a release's proof, the CMS status). Ordinary
 * queues decide in a few milliseconds; queues built to make the exact search slow (dense clashes over 100+ goals) end
 * "undecided": the build waits and says so, the status shows it, and nothing is released until a search decides.
 */
export const SEARCH_DEADLINE_MS = 2_000;

/** The goals of one day with exactly `quota` of each difficulty, or null when none exists (see findMinutoDay). */
function dayAt(
  usable: ReadonlyMap<Difficulty, readonly GoalCandidate[]>, quota: Record<Difficulty, number>, anyDay: boolean, work: { until: number; steps: number },
): Record<Difficulty, GoalCandidate[]> | null | typeof UNDECIDED {
  const lists = DIFFICULTIES.map((d) => ({ d, list: [...(usable.get(d) ?? [])], q: quota[d] }));
  // Too few goals, scorers or matches in one difficulty: no day with this quota.
  for (const { list, q } of lists) {
    if (list.length < q) return null;
    if (new Set(list.map((c) => keysOf(c.goal).s)).size < q || new Set(list.map((c) => keysOf(c.goal).m)).size < q) return null;
  }
  // Every set of difficulties together must hold as many goals with no shared match or scorer as its places: a maximum
  // matching over their goals (a goal is an edge from its scorer to its match). Necessary for a day, and cheap; it ends
  // most impossible cases before any enumeration.
  for (const mask of [1, 2, 3, 4, 5, 6, 7]) {
    const part = lists.filter((_, i) => mask & (1 << i));
    const need = part.reduce((n, l) => n + l.q, 0);
    if (need > 0 && (matchTier(part.flatMap((l) => l.list), need, [], false)?.length ?? 0) < need) return null;
  }
  // Enumerate the two with the fewest combinations; match the third.
  const [A, B, C] = [...lists].sort((x, y) => binomial(x.list.length, x.q) - binomial(y.list.length, y.q) || y.list.length - x.list.length);
  const fitsAll = (c: GoalCandidate, chosen: readonly GoalCandidate[]) => !chosen.some((p) => clash(p.goal, c.goal));
  const over = (goals: readonly GoalCandidate[]) => {
    const n = new Map<string, number>();
    for (const g of goals) n.set(g.goal.comp, (n.get(g.goal.comp) ?? 0) + 1);
    return [...n.values()].some((v) => v > SAME_COMPETITION_MAX);
  };
  let witness: Record<Difficulty, GoalCandidate[]> | null = null;
  // Pairs tried since the first day was found (the preference's bounded scan).
  let afterWitness = 0;
  // Ten goals with at most 5 per competition need two competitions at least: with fewer, the first day found is the day.
  const preferable = new Set(lists.flatMap((l) => l.list.map((c) => c.goal.comp))).size * SAME_COMPETITION_MAX >= MINUTO_PATTERN.length;
  // Clash-free combinations of `list` of size `q`, oldest first, that fit `fixed`; `visit` returns true to stop.
  let undecided = false;
  // The deadline is checked as the work goes (every combination step, failed ones included), cheaply.
  const late = () => (++work.steps & 255) === 0 && Date.now() > work.until;
  const combos = (list: readonly GoalCandidate[], q: number, fixed: readonly GoalCandidate[], visit: (picked: GoalCandidate[]) => boolean) => {
    const picked: GoalCandidate[] = [];
    const go = (from: number): boolean => {
      if (picked.length === q) return visit([...picked]);
      for (let i = from; i <= list.length - (q - picked.length); i++) {
        if (undecided || late()) {
          undecided = true;
          return true;
        }
        const c = list[i]!;
        if (!fitsAll(c, picked) || !fitsAll(c, fixed)) continue;
        picked.push(c);
        if (go(i + 1)) return true;
        picked.pop();
      }
      return false;
    };
    go(0);
  };
  // Whether the goals left of some difficulties, beside `fixed`, can still fill their places (as the check above).
  const stillPossible = (parts: ReadonlyArray<{ list: readonly GoalCandidate[]; q: number }>, fixed: readonly GoalCandidate[]) => {
    const left = parts.map((p) => ({ list: p.list.filter((g) => fitsAll(g, fixed)), q: p.q }));
    for (const mask of [1, 2, 3]) {
      const part = left.filter((_, i) => mask & (1 << i));
      const need = part.reduce((n, l) => n + l.q, 0);
      if (need > 0 && (matchTier(part.flatMap((l) => l.list), need, [], false)?.length ?? 0) < need) return false;
    }
    return true;
  };
  // The combinations of A that left B and C with no day, by the goals of B and C they leave (many combinations of A,
  // the hard goals say, clash with none of B and C: the same work is not done again for each of them).
  const failed = new Set<string>();
  combos(A.list, A.q, [], (a) => {
    let stop = false;
    // A combination of A that leaves B and C (alone or together) unable to fill their places is passed over at once.
    if (!stillPossible([B, C], a)) return false;
    const leftKey = [...B.list, ...C.list].filter((g) => fitsAll(g, a)).map((g) => g.row.id).join(',');
    if (failed.has(leftKey)) return false;
    let dayHere = false;
    combos(B.list, B.q, a, (b) => {
      if (witness && ++afterWitness > PREFERENCE_PAIRS) {
        stop = true;
        return true;
      }
      const fixed = [...a, ...b];
      const rest = C.list.filter((g) => fitsAll(g, fixed));
      let c = matchTier(rest, C.q, fixed, false);
      if (!c) return false;
      // Over the competition limit: the same matching again, trying the competitions with the fewest goals first.
      if (over([...fixed, ...c])) c = matchTier(rest, C.q, fixed, true) ?? c;
      const day = { [A.d]: a, [B.d]: b, [C.d]: c } as Record<Difficulty, GoalCandidate[]>;
      dayHere = true;
      witness ??= day;
      if (anyDay || !preferable || !over([...fixed, ...c])) {
        witness = day;
        stop = true;
        return true;
      }
      return false;
    });
    if (undecided) return true;
    if (!dayHere && !stop) failed.add(leftKey);
    return stop;
  });
  if (undecided && !witness) return UNDECIDED;
  return witness;
}

/**
 * Pure: `q` goals of `list` (all of one difficulty, none clashing with `fixed`) with no two from one match or by one
 * scorer, or null when there are not that many: a maximum bipartite matching (scorers to matches, a goal per edge) by
 * augmenting paths, oldest goals first (`byCompetition`: those of the competitions with the fewest goals in `fixed` first).
 */
function matchTier(list: readonly GoalCandidate[], q: number, fixed: readonly GoalCandidate[], byCompetition: boolean): GoalCandidate[] | null {
  if (q === 0) return [];
  const count = new Map<string, number>();
  for (const g of fixed) count.set(g.goal.comp, (count.get(g.goal.comp) ?? 0) + 1);
  const already = (c: GoalCandidate) => (byCompetition ? count.get(c.goal.comp) ?? 0 : 0);
  const order = [...list].sort((x, y) => already(x) - already(y) || x.age - y.age);
  const byScorer = new Map<string, GoalCandidate[]>();
  for (const c of order) {
    const k = keysOf(c.goal).s;
    byScorer.set(k, [...(byScorer.get(k) ?? []), c]);
  }
  const matchOwner = new Map<string, { scorer: string; goal: GoalCandidate }>();
  const tryScorer = (scorer: string, seen: Set<string>): boolean => {
    for (const c of byScorer.get(scorer)!) {
      const m = keysOf(c.goal).m;
      if (seen.has(m)) continue;
      seen.add(m);
      const owner = matchOwner.get(m);
      if (!owner || tryScorer(owner.scorer, seen)) {
        matchOwner.set(m, { scorer, goal: c });
        return true;
      }
    }
    return false;
  };
  let size = 0;
  for (const scorer of byScorer.keys()) {
    if (tryScorer(scorer, new Set())) size++;
    if (size === q) return [...matchOwner.values()].map((o) => o.goal);
  }
  return null;
}

/**
 * Which of `goals` are published on either side, now or ever (ledger, stored days, the pool), by id or by fingerprint:
 * the same answer as publishedGoals for those goals, read only for them (the CMS status asks on every poll).
 */
export async function publishedAmong(tx: Db, goals: ReadonlyArray<{ id: string; fingerprint: string }>): Promise<{ ids: Set<string>; prints: Set<string> }> {
  if (goals.length === 0) return { ids: new Set(), prints: new Set() };
  const ids = goals.map((g) => g.id);
  const prints = goals.map((g) => g.fingerprint);
  const [pool] = await tx<Array<{ present: boolean }>>`SELECT to_regclass('public.duel_pool') IS NOT NULL AS present`;
  // As publishedKeys: the ledger (the pool side only when there is a pool), and the goals stored now, each read the way
  // the seed reads it (a stored goal counts only when it is a valid goal, by its own id and fingerprint).
  const ledger = await tx<Array<{ id: string; fingerprint: string }>>`
    SELECT goal_id AS id, fingerprint FROM minuto_content_ledger
     WHERE (side = 'day' OR ${pool?.present ?? false}) AND (goal_id = ANY(${ids}::text[]) OR fingerprint = ANY(${prints}::text[]))`;
  const stored = await tx<Array<{ goal: unknown }>>`
    SELECT g AS goal FROM minuto_days d, jsonb_array_elements(d.goals) g
     WHERE g->>'id' = ANY(${ids}::text[]) OR g->>'fingerprint' = ANY(${prints}::text[])`;
  const pooled = pool?.present
    ? await tx<Array<{ goal: unknown }>>`
        SELECT payload AS goal FROM duel_pool
         WHERE game = 'minuto' AND day_part IS NULL AND (payload->>'id' = ANY(${ids}::text[]) OR payload->>'fingerprint' = ANY(${prints}::text[]))`
    : [];
  const parsed = [...stored, ...pooled].flatMap((r) => {
    const p = goalSchema.safeParse(r.goal);
    return p.success ? [{ id: p.data.id, fingerprint: p.data.fingerprint }] : [];
  });
  const all = [...ledger, ...parsed];
  return { ids: new Set(all.map((k) => k.id)), prints: new Set(all.map((k) => k.fingerprint)) };
}

/** Every goal published on either side, now or ever (ledger, stored days, the pool), by id and by fingerprint. */
export async function publishedGoals(tx: Db): Promise<{ ids: Set<string>; prints: Set<string> }> {
  const [pool] = await tx<Array<{ present: boolean }>>`SELECT to_regclass('public.duel_pool') IS NOT NULL AS present`;
  const keys = [...(await publishedKeys(tx as never, 'day')), ...(pool?.present ? await publishedKeys(tx as never, 'pool') : [])];
  return { ids: new Set(keys.map((k) => k.id)), prints: new Set(keys.map((k) => k.fingerprint)) };
}

/** The candidates behind `rows`, by key. */
async function candidatesOf(tx: Db, rows: readonly GoalRow[]): Promise<Map<string, unknown>> {
  if (rows.length === 0) return new Map();
  const found = await tx<Array<{ key: string; goal: unknown }>>`SELECT key, goal FROM harness.minuto_candidates WHERE key = ANY(${rows.map((r) => r.subject_key)}::text[])`;
  return new Map(found.map((c) => [c.key, c.goal]));
}

/**
 * The ready goals that can still be used, by difficulty, oldest first. A round whose goal cannot be stored, or whose
 * goal is already published anywhere, is dropped here with the reason.
 */
export async function usableGoals(tx: Db, ready: readonly GoalRow[], drop: (row: GoalRow, why: string) => Promise<void>): Promise<Map<Difficulty, GoalCandidate[]>> {
  const candidates = await candidatesOf(tx, ready);
  // Published anywhere, now or ever: looked up for these goals only.
  const published = await publishedAmong(tx, [...candidates.values()].flatMap((g) => {
    const x = (g ?? {}) as { id?: unknown; fingerprint?: unknown };
    return typeof x.id === 'string' && typeof x.fingerprint === 'string' ? [{ id: x.id, fingerprint: x.fingerprint }] : [];
  }));
  const usable = new Map<Difficulty, GoalCandidate[]>(DIFFICULTIES.map((d) => [d, []]));
  const kept = new Set<string>();
  for (const [age, row] of ready.entries()) {
    const candidate = candidates.get(row.subject_key);
    if (candidate === undefined) {
      await drop(row, 'its goal is no longer among the candidates');
      continue;
    }
    // Anything unexpected in a round ends that round, not the whole build.
    let made: ReturnType<typeof minutoGoal>;
    try {
      made = minutoGoal(candidate, row.checked, row.localized);
    } catch (err) {
      logger.warn({ err, round: row.number }, 'Day round could not be read');
      made = { ok: false, why: 'it could not be read' };
    }
    if (!made.ok) {
      await drop(row, `could not be stored: ${made.why}`);
      continue;
    }
    const goal = made.goal;
    // A day's review shows its minutes and duel goals are played over and over: a goal is published once, anywhere.
    if (published.ids.has(goal.id) || published.prints.has(goal.fingerprint) || kept.has(goal.fingerprint)) {
      await drop(row, 'this goal was already used');
      continue;
    }
    if (goal.tier !== row.difficulty) {
      await drop(row, 'its difficulty is not its candidate\'s');
      continue;
    }
    kept.add(goal.fingerprint);
    usable.get(row.difficulty)!.push({ row, goal, age });
  }
  return usable;
}

/**
 * Puts ten ready goals together into the next day and stores it, inside the caller's transaction (which already holds
 * the builder's lock for this game). Returns the day, or null when there are not enough goals for one.
 */
export async function minutoDay(
  tx: Db, ready: Array<GoalRow & { version: string }>, drop: (row: GoalRow, why: string) => Promise<void>,
  built: (day: string, number: number, rows: GoalRow[], substituted: number) => Promise<void>,
  opts: { substitute: boolean; plan: MinutoPlan; onBlocked?: (goals: ClashingGoal[]) => Promise<void>; onUndecided?: () => Promise<void> },
): Promise<string | null | 'replan'> {
  // The lock both Minuto seeds take (days and pool): nothing is published beside this day while it is compared.
  await tx`SELECT pg_advisory_xact_lock(hashtext(${MINUTO_CONTENT_LOCK}))`;
  const [last] = await tx<Array<{ day: string | null }>>`SELECT max(day)::text AS day FROM public.minuto_days`;
  if (!last?.day) return null;
  const next = addDays(last.day, 1);
  let dropped = 0;
  const usable = await usableGoals(tx, ready, async (row, why) => {
    // One held back for a word stays ready (harness.days.ts) and the plan was made without it: planning again would meet it for ever.
    if (!why.includes(BROKEN_NOTE)) dropped++;
    await drop(row, why);
  });
  // A round that could not be stored was dropped: what easy has (or has not) run out of, and so the plan, may change
  // with it. The drop is committed and the day planned again before anything is stored.
  if (dropped > 0) return 'replan';
  // The plan was worked out outside this transaction: it is used only for the state it was worked out from. Anything
  // changed since (a round, a publication, substitution): nothing is stored now; the build plans again at once.
  if (blockKey(opts.substitute, ready, usable) !== opts.plan.key) return 'replan';
  const plan = opts.plan;
  if (plan.undecided) {
    await opts.onUndecided?.();
    return null;
  }
  if (!plan.pickIds) {
    // No day exists among these goals (the search is exact). Enough goals, but no day: blocked by clashes. Nothing is
    // dropped or released here; the owner chooses which goal to release in the CMS (owner, 2026-12-01).
    if (plan.block) await opts.onBlocked?.(plan.block);
    return null;
  }
  const byId = new Map([...usable.values()].flat().map((c) => [c.row.id, c]));
  const picks = plan.pickIds.map((id) => byId.get(id)!);
  let parsed;
  try {
    parsed = parseDayFile(next, { day: next, number: dayNumber(next), goals: picks.map((p) => p.goal) });
  } catch (err) {
    // The seed's messages name positions and fields only, never a minute. The refused goal is dropped, and the day is
    // planned again without it.
    const message = err instanceof Error ? err.message : 'refused';
    const at = /goal (\d+)/.exec(message);
    if (!at) throw err;
    const bad = picks[Number(at[1]) - 1]!;
    await drop(bad.row, `the game's checks refused it: ${message.replace(/^[^:]*: /, '').replace(/^goal \d+:? ?/, '')}`);
    return 'replan';
  }
  // Stored on this connection, inside this transaction: the day and the rounds it was built from, together or not at all.
  await seedDaysWithin(tx as never, [parsed], { dryRun: false, allowCorrection: false, allowPoolOverlap: false, append: true });
  // How many easy places a medium goal took: the day says so in its event.
  await built(next, parsed.number, picks.map((p) => p.row), plan.substituted);
  return next;
}

/**
 * Pure: how many more days the goals on their way (planned to ready) and the unplanned candidates can make, at most:
 * the difficulty that runs out first decides. `substitute`: medium goals may take easy places (once easy has run out).
 */
export function possibleDays(open: Record<Difficulty, number>, left: Record<Difficulty, number>, perDay: Record<Difficulty, number> = MINUTO_PER_DAY, substitute = false): number {
  const have = (d: Difficulty) => Math.max(0, open[d]) + Math.max(0, left[d]);
  const each = Math.min(...DIFFICULTIES.map((d) => (perDay[d] > 0 ? Math.floor(have(d) / perDay[d]) : Infinity)));
  if (!substitute) return each;
  const easyOrMedium = perDay.easy + perDay.medium > 0 ? Math.floor((have('easy') + have('medium')) / (perDay.easy + perDay.medium)) : Infinity;
  return Math.min(easyOrMedium, perDay.medium > 0 ? Math.floor(have('medium') / perDay.medium) : Infinity, perDay.hard > 0 ? Math.floor(have('hard') / perDay.hard) : Infinity);
}

/**
 * The version of a round as a person saw it: its plan, its id and its last change. A release or an undo is refused
 * unless it names the version the round has now, so a request sent twice, or replayed after the round was planned
 * again, cannot act on what the round has become.
 */
// (In SQL: md5(r.id::text || '|' || coalesce(r.plan_job_id::text, '') || '|' || r.updated_at::text), written out where used.)

/**
 * The state a block is decided from, cheap to read (no search): the ready rounds with their versions, which of them can
 * be used (still candidates, valid, not published anywhere, as the build would take them), and whether easy has run out.
 * `key` names that state: equal keys, equal answers.
 */
export async function minutoBlockState(db: Db, substitute: boolean) {
  const ready = await db<Array<GoalRow & { version: string }>>`
    SELECT r.id, r.number, r.difficulty, r.subject_key, r.checked, r.localized,
           md5(r.id::text || '|' || coalesce(r.plan_job_id::text, '') || '|' || r.updated_at::text) AS version
      FROM harness.day_rounds r WHERE r.game = 'minuto' AND r.status = 'ready' ORDER BY r.updated_at, r.number`;
  // A round that could not be stored is left out here (the build drops it, with its reason); nothing is written.
  const usable = await usableGoals(db, ready, async () => undefined);
  return { key: blockKey(substitute, ready, usable), usable, versionOf: new Map(ready.map((r) => [r.id, r.version])) };
}

/** The name of the state a day or a block is decided from: substitution, the ready rounds' versions, the usable ones. */
export function blockKey(substitute: boolean, ready: ReadonlyArray<{ version: string }>, usable: ReadonlyMap<Difficulty, readonly GoalCandidate[]>): string {
  const usableIds = [...usable.values()].flat().map((c) => c.row.id).sort();
  return `${substitute}|${ready.map((r) => r.version).join(',')}|${usableIds.join(',')}`;
}

/** The last answer of minutoBlock, by the state it was worked out from (minutoBlockState's key). */
let blockCache: { key: string; value: ClashingGoal[] | null; undecided?: boolean } | null = null;
/** How many times minutoBlock ran the search (not answered from blockCache): for tests. */
export const blockSearches = { count: 0 };

/** Remembers a block decided elsewhere (the build's plan) for the state it was decided from. */
export function rememberBlock(key: string, value: ClashingGoal[] | null): void {
  blockCache = { key, value };
}

/**
 * Read-only: the ready goals blocked by clashes now (see clashBlock), or null, with the state it was decided from. The
 * answer is kept for that state (ready rounds, their versions, which can be used, substitution): asked again with the
 * state unchanged (a seed publishing a ready goal changes it), the search does not run again. Undecided (the search's
 * deadline passed) is kept as well; the build's plan, which decides with its own search, replaces it.
 */
export async function minutoBlock(
  db: Db, substitute: boolean,
): Promise<{ key: string; block: Array<ClashingGoal & { version: string }> | null; undecided: boolean }> {
  const state = await minutoBlockState(db, substitute);
  if (blockCache?.key !== state.key) {
    blockSearches.count++;
    const decided = clashBlock(state.usable, substitute);
    // Undecided is kept for the state too, so polls do not each spend the deadline again; a build that decides (its
    // plan, rememberBlock) replaces it.
    blockCache = decided === 'undecided' ? { key: state.key, value: null, undecided: true } : { key: state.key, value: decided };
  }
  if (blockCache.undecided) return { key: state.key, block: null, undecided: true };
  return { key: state.key, block: blockCache.value?.map((g) => ({ ...g, version: state.versionOf.get(g.row.id)! })) ?? null, undecided: false };
}

/**
 * The build's decision, worked out outside its write transaction (the search is the slow part): the day's goals (round
 * ids) and how many substitutes, or the block, for the state named by `key`. The build stores it only if the state under
 * its lock has the same key. The block it finds is kept for the CMS status.
 */
export interface MinutoPlan {
  key: string; substitute: boolean; pickIds: string[] | null; substituted: number; block: ClashingGoal[] | null;
  /** The search reached its deadline without an answer: nothing is stored, the build waits and says so. */
  undecided: boolean;
}

export async function planMinutoDay(db: Db, substitute: boolean): Promise<MinutoPlan> {
  const state = await minutoBlockState(db, substitute);
  const found = findMinutoDay(state.usable, substitute);
  if (found.undecided) return { key: state.key, substitute, pickIds: null, substituted: 0, block: null, undecided: true };
  const block = found.picks ? null : (clashBlock(state.usable, substitute, true) as ClashingGoal[] | null);
  rememberBlock(state.key, block);
  return { key: state.key, substitute, pickIds: found.picks?.map((p) => p.row.id) ?? null, substituted: found.substituted, block, undecided: false };
}

/** A ready goal that shares a match or a scorer with other ready goals (by their round numbers). */
export interface ClashingGoal { row: GoalRow; goal: MinutoGoal; clashesWith: number[] }

/** Pure: whether the ready goals are too few for a day in some difficulty (medium taking easy places with `substitute`). */
export function tooFewForADay(usable: ReadonlyMap<Difficulty, readonly GoalCandidate[]>, substitute: boolean): boolean {
  const count = (d: Difficulty) => usable.get(d)?.length ?? 0;
  return substitute
    ? count('hard') < MINUTO_PER_DAY.hard || count('medium') < MINUTO_PER_DAY.medium || count('easy') + count('medium') < MINUTO_PER_DAY.easy + MINUTO_PER_DAY.medium
    : DIFFICULTIES.some((d) => count(d) < MINUTO_PER_DAY[d]);
}

/**
 * Pure: when every difficulty has enough ready goals but no day exists (blocked by clashes), the ready goals that share a
 * match or a scorer with another ready goal, each with those it clashes with; else null. `searched`: the caller already
 * ran the search and it found no day. Past the search's deadline the answer is 'undecided'.
 */
export function clashBlock(
  usable: ReadonlyMap<Difficulty, readonly GoalCandidate[]>, substitute: boolean, searched = false,
): ClashingGoal[] | null | 'undecided' {
  if (tooFewForADay(usable, substitute)) return null;
  // Whether any day exists is all that matters here: the search stops at the first one (no competition preference).
  if (!searched) {
    const found = findMinutoDay(usable, substitute, { anyDay: true });
    if (found.undecided) return 'undecided';
    if (found.picks) return null;
  }
  const all = [...usable.values()].flat();
  return all
    .map((c) => ({ row: c.row, goal: c.goal, clashesWith: all.filter((o) => o !== c && clash(o.goal, c.goal)).map((o) => o.row.number) }))
    .filter((c) => c.clashesWith.length > 0);
}

/**
 * Pure: what the days still to be built need of each difficulty, `days` of them: easy places beyond the easy goals there
 * are (`easyAvailable`: on their way plus unplanned) go to medium goals, which take them once easy runs out.
 */
export function daysNeed(days: number, easyAvailable: number, perDay: Record<Difficulty, number> = MINUTO_PER_DAY): Record<Difficulty, number> {
  const need = { easy: days * perDay.easy, medium: days * perDay.medium, hard: days * perDay.hard };
  const short = Math.max(0, need.easy - Math.max(0, easyAvailable));
  return { easy: need.easy - short, medium: need.medium + short, hard: need.hard };
}

/**
 * Pure: `want` cut to the room left under the open-round limit (`room` = the limit minus every round on its way), in the
 * same proportions; places freed by rounding go to whoever was cut most.
 */
export function capToRoom(want: Record<Difficulty, number>, room: number): Record<Difficulty, number> {
  const total = DIFFICULTIES.reduce((n, d) => n + want[d], 0);
  const left = Math.max(0, Math.floor(room));
  if (total <= left) return { ...want };
  const out = { easy: 0, medium: 0, hard: 0 };
  for (const d of DIFFICULTIES) out[d] = Math.floor((want[d] * left) / total);
  let spare = left - DIFFICULTIES.reduce((n, d) => n + out[d], 0);
  while (spare > 0) {
    const d = [...DIFFICULTIES].sort((a, b) => (want[b] - out[b]) - (want[a] - out[a]))[0]!;
    out[d]++;
    spare--;
  }
  return out;
}





/** One line a person (or the planner) reads about a goal, without its minute. */
export function goalLine(goal: Pick<MinutoGoal, 'comp' | 'year' | 'stage' | 'date' | 'home' | 'away' | 'score' | 'aet' | 'pens' | 'scorer' | 'scoreAfter' | 'penalty'>): string {
  const extra = goal.pens ? ` (${goal.pens[0]}–${goal.pens[1]} on penalties)` : goal.aet ? ' (after extra time)' : '';
  return `${goal.comp} ${goal.year} ${goal.stage}, ${goal.date}: ${goal.home.name.en} ${goal.score[0]}–${goal.score[1]} ${goal.away.name.en}${extra}; ${goal.scorer.name.en}${goal.penalty ? ' (penalty)' : ''} made it ${goal.scoreAfter[0]}–${goal.scoreAfter[1]}`;
}

/** A candidate as the planner sees it: what the goal is, never its minute. */
export interface PlanCandidate {
  key: string;
  tier: Difficulty;
  /** The round's subject: who scored, in which match. */
  subject: string;
  line: string;
}

/** Days whose worth of held rounds is ordered again. More of them is a mistake in the check of words, not in the rounds, and asking for more would never end. */
const REPLACE_DAYS = 2;
/** Pure: the rounds on their way without those that are finished and held for a word: no day can take them. */
export const withoutHeld = (open: Record<Difficulty, number>, held: Record<Difficulty, number>, perDay: Record<Difficulty, number>): Record<Difficulty, number> => {
  const left = (d: Difficulty) => open[d] - Math.min(held[d], REPLACE_DAYS * perDay[d]);
  return { easy: left('easy'), medium: left('medium'), hard: left('hard') };
};
/** Pure: a finished round that is still held for a word. `made`: the game's own look at it, now: the word may be allowed or corrected since the note was written. */
export function heldForWord(note: string | null, made: () => { ok: true } | { ok: false; why: string }): boolean {
  if (!note?.includes(BROKEN_NOTE)) return false;
  try { const now = made(); return !now.ok && now.why.includes(BROKEN_NOTE); } catch { return false; }
}

const OPEN_STATUSES = ['planned', 'written', 'checked', 'localized', 'ready'];

/** A candidate still to choose from, as the inventory found it. */
export interface InventoryCandidate {
  key: string;
  tier: Difficulty;
  goal: MinutoGoal;
  /** Its last round was released for clashing (RELEASED). */
  released: boolean;
  /** It shares a match or a scorer with a goal on its way now. */
  clashesOpen: boolean;
}

/** Candidates checked between two pauses, so games on the server go on. */
const GOALS_AT_ONCE = 20;

/**
 * Where Minuto stands, read in ONE statement (one snapshot): the goals on their way by difficulty, the easy ones still
 * before "ready", and the candidates still to choose from, most famous first (not planned yet, or dropped only because
 * a job gave up or because it clashed; a valid goal of its tier with plain names; not published anywhere, by id or
 * fingerprint). The day build, ordering, the easy-ran-out rule and the CMS all decide from it, so no
 * round moving between two reads can be counted twice or not at all.
 */
export async function minutoInventory(db: Db): Promise<{ open: Record<Difficulty, number>; held: Record<Difficulty, number>; easyInProgress: number; candidates: InventoryCandidate[]; left: Record<Difficulty, number> }> {
  const open = { easy: 0, medium: 0, hard: 0 };
  const held = { easy: 0, medium: 0, hard: 0 };
  const left = { easy: 0, medium: 0, hard: 0 };
  const [table] = await db<Array<{ present: boolean }>>`SELECT to_regclass('harness.minuto_candidates') IS NOT NULL AS present`;
  if (!table?.present) return { open, held, easyInProgress: 0, candidates: [], left };
  const rows = await db<Array<{ key: string | null; tier: Difficulty | null; goal_id: string | null; fingerprint: string | null; goal: unknown; status: string | null; note: string | null; difficulty: Difficulty | null; checked: unknown; localized: unknown }>>`
    SELECT c.key, c.tier, c.goal_id, c.fingerprint, c.goal, r.status, r.note, r.difficulty, r.checked, r.localized
      FROM harness.minuto_candidates c
      FULL JOIN (SELECT subject_key, status, note, difficulty, CASE WHEN status = 'ready' THEN checked END AS checked, CASE WHEN status = 'ready' THEN localized END AS localized FROM harness.day_rounds WHERE game = 'minuto') r ON r.subject_key = c.key
     ORDER BY c.fame DESC NULLS LAST, c.key`;
  const valid = (raw: unknown) => {
    const made = checkGoal(raw);
    return 'goal' in made ? made.goal : null;
  };
  let easyInProgress = 0;
  const busy = new Set<string>();
  for (const r of rows) {
    if (!r.status || !OPEN_STATUSES.includes(r.status) || !r.difficulty) continue;
    open[r.difficulty]++;
    if (r.status === 'ready' && heldForWord(r.note, () => minutoGoal(r.goal, r.checked, r.localized))) held[r.difficulty]++;
    if (r.difficulty === 'easy' && r.status !== 'ready') easyInProgress++;
    const g = valid(r.goal);
    if (g) busy.add(`m:${matchOf(g)}`).add(`s:${scorerOf(g)}`);
  }
  const free = rows.filter((r) => r.key && r.tier && (!r.status || (r.status === 'dropped' && (r.note?.includes(' gave up: ') || r.note?.startsWith(RELEASED)))));
  // Asked for these goals only: reading every goal ever published held a server up for 2 s.
  const published = await publishedAmong(db, free.map((r) => ({ id: r.goal_id!, fingerprint: r.fingerprint! })));
  const candidates: InventoryCandidate[] = [];
  for (const [at, r] of free.entries()) {
    if (at % GOALS_AT_ONCE === GOALS_AT_ONCE - 1) await yieldToGames();
    const g = valid(r.goal);
    if (!g || g.tier !== r.tier || published.ids.has(r.goal_id!) || published.prints.has(r.fingerprint!)) continue;
    if ([g.home.name, g.away.name, g.scorer.name].flatMap((n) => Object.values(n)).some((t) => typeof t === 'string' && (nameProblem(t) || namesMinuteValue(t, g.minute)))) continue;
    const c = { key: r.key!, tier: r.tier!, goal: g, released: Boolean(r.note?.startsWith(RELEASED)), clashesOpen: busy.has(`m:${matchOf(g)}`) || busy.has(`s:${scorerOf(g)}`) };
    candidates.push(c);
    // A goal released for clashing counts (and is offered) again once nothing it clashes with is on its way.
    if (!(c.released && c.clashesOpen)) left[c.tier]++;
  }
  return { open: withoutHeld(open, held, MINUTO_PER_DAY), held, easyInProgress, candidates, left };
}

/**
 * The most famous candidates of each difficulty that are not planned yet and not published anywhere: what the planner
 * chooses from. `want`: how many of each are asked for; up to three times as many are offered. Goals that share a match
 * or a scorer with another goal on offer or on its way are offered last: a day takes one per match and per scorer, but
 * the queue may hold both (the day's search picks the ten that fit). A goal released for clashing is offered only once
 * nothing it clashes with is on its way (as minutoInventory counts it).
 */
export async function planCandidates(tx: Db, want: Record<Difficulty, number>): Promise<Record<Difficulty, PlanCandidate[]>> {
  const out: Record<Difficulty, PlanCandidate[]> = { easy: [], medium: [], hard: [] };
  const { candidates } = await minutoInventory(tx);
  if (candidates.length === 0) return out;
  const busy = new Set<string>();
  const later: InventoryCandidate[] = [];
  const offer = (c: InventoryCandidate) => {
    const g = c.goal;
    out[c.tier].push({ key: c.key, tier: c.tier, subject: `${g.scorer.name.en}: ${g.home.name.en} v ${g.away.name.en}, ${g.date}`.slice(0, 120), line: goalLine(g) });
  };
  const room = (d: Difficulty) => want[d] > 0 && out[d].length < Math.max(want[d] * 3, want[d] + 5);
  for (const c of candidates) {
    if (!room(c.tier) || (c.released && c.clashesOpen)) continue;
    const marks = [`m:${matchOf(c.goal)}`, `s:${scorerOf(c.goal)}`];
    if (c.clashesOpen || marks.some((m) => busy.has(m))) {
      later.push(c);
      continue;
    }
    for (const m of marks) busy.add(m);
    offer(c);
  }
  for (const c of later) if (room(c.tier)) offer(c);
  return out;
}

/** How many candidates of each difficulty are still to choose from (see minutoInventory). */
export async function candidatesLeft(db: Db): Promise<Record<Difficulty, number>> {
  return (await minutoInventory(db)).left;
}

/**
 * The start of the note of a round that ended without a verdict on its goal (it only clashed with the goals waiting): the
 * goal stays a candidate and may be planned again, like one whose job gave up (rounds_planned knows the same prefix).
 */
export const RELEASED = 'released: ';

/** The minute as it is written ("45+2'"). */
export const minuteText = (m: { base: number; added: number }) => (m.added ? `${m.base}+${m.added}'` : `${m.base}'`);

export interface CandidateRow {
  key: string;
  goal: MinutoGoal;
  goal_id: string;
  fingerprint: string;
  tier: Difficulty;
  fame: number;
  sources: string[];
  checks: string[];
  /** The minute in official match data, as the private pipeline found it: always the goal's minute. */
  official: { minute: { base: number; added: number }; source: string; data?: string; method?: string };
}

/**
 * Pure: the candidates of a private candidates file ({game: 'minuto', items: [{key, goal, fame, sources, checks}]}),
 * each validated with the seed's own checks. A bad item refuses the whole file, named by its position only (never a
 * goal or a minute). `minFame`: items below it are left out (counted in `belowFloor`). An item whose team or scorer
 * name is not a plain name, whose scorer stands in Latin letters in a language with its own, or whose name carries a number equal to the minute, is left out too (counted in `badNames`): such a
 * name would show the checker a page or the players the answer.
 */
export function parseCandidates(raw: unknown, opts: { minFame: number }): { rows: CandidateRow[]; belowFloor: number; badNames: number } {
  const file = (raw ?? {}) as { game?: unknown; items?: unknown };
  if (file.game !== 'minuto') throw new Error('candidates file game must be "minuto"');
  if (!Array.isArray(file.items) || file.items.length === 0) throw new Error('candidates file needs a non-empty items array');
  const seen = new Set<string>();
  const rows: CandidateRow[] = [];
  let belowFloor = 0;
  let badNames = 0;
  file.items.forEach((item: unknown, i: number) => {
    const fail = (why: string): never => { throw new Error(`item ${i}: ${why}`); };
    const it = (item ?? {}) as { key?: unknown; goal?: unknown; fame?: unknown; sources?: unknown; checks?: unknown; official?: unknown };
    const checked = checkGoal(it.goal);
    // A name that names the minute is a name problem (left out and counted), not a broken file; the minute anywhere
    // else (a photo credit, a crest), or a wrong key, still refuses the file.
    const leak = 'reason' in checked ? /^public text names the minute \((.*)\)$/.exec(checked.reason) : null;
    // The item's own facts (fame, sources, the official minute) are checked for every goal, a left-out one too.
    const meta = (minute: { base: number; added: number }) => {
      const fame = typeof it.fame === 'number' && Number.isFinite(it.fame) ? it.fame : fail('fame must be a number');
      const sources = Array.isArray(it.sources) && it.sources.every((s) => typeof s === 'string' && /^https:\/\/\S+$/.test(s) && s.length <= 1000) ? (it.sources as string[]) : fail('sources must be https pages');
      const checks = Array.isArray(it.checks) && it.checks.every((s) => typeof s === 'string' && /^[a-z_]{2,40}$/.test(s)) ? (it.checks as string[]) : fail('checks must be source names');
      // A candidate is a goal two sources agree on: the file names them.
      if (new Set(checks).size < 2) fail('checks must name the two sources that agree on the goal');
      if (sources.length === 0) fail('sources must give at least one page');
      // Two sources were wrong together on ~0.4% of the goals checked officially: a candidate needs the official minute.
      const o = (it.official ?? {}) as { minute?: { base?: unknown; added?: unknown }; source?: unknown; data?: unknown; method?: unknown };
      if (!sameMinute(o.minute, minute)) fail('no official minute equal to the goal\'s');
      // The same rule as the table's check (an https address with a dotted host), so a dry run refuses what a write would.
      if (typeof o.source !== 'string' || !/^https:\/\/[^/\s.]+(\.[^/\s.]+)+(\/|$)/.test(o.source) || /\s/.test(o.source) || o.source.length > 1000) fail('the official minute has no page');
      const official = {
        minute: { base: minute.base, added: minute.added }, source: o.source as string,
        ...(typeof o.data === 'string' && /^https:\/\/\S+$/.test(o.data) ? { data: o.data.slice(0, 1000) } : {}),
        ...(typeof o.method === 'string' ? { method: o.method.slice(0, 200) } : {}),
      };
      return { fame, sources, checks, official };
    };
    const once = (keys: string[]) => {
      for (const k of keys) {
        if (seen.has(k)) fail('the same goal twice');
        seen.add(k);
      }
    };
    if (leak && leak[1]!.split(', ').every((path) => /^(home|away|scorer)\.name\./.test(path))) {
      const raw = (it.goal ?? {}) as { id?: unknown; minute?: { base?: unknown; added?: unknown } };
      if (typeof it.key !== 'string' || typeof raw.id !== 'string' || it.key !== raw.id.replace(/-/g, '')) fail('key must be the goal id without hyphens');
      const m = raw.minute;
      if (!m || !Number.isInteger(m.base) || !Number.isInteger(m.added)) fail('the goal has no valid minute');
      meta({ base: m!.base as number, added: m!.added as number });
      once([`key:${raw.id}`]);
      badNames++;
      return;
    }
    if ('reason' in checked) return fail(checked.reason);
    const goal = checked.goal;
    const names = [goal.home.name, goal.away.name, goal.scorer.name].flatMap((n) => Object.values(n)).filter((t): t is string => typeof t === 'string');
    const badName = names.some((t) => nameProblem(t) || namesMinuteValue(t, goal.minute)) || scorerInLatin(goal.scorer.name).length > 0;
    if (typeof it.key !== 'string' || it.key !== goal.id.replace(/-/g, '') || !/^[a-z0-9]{2,120}$/.test(it.key)) fail('key must be the goal id without hyphens');
    const { fame, sources, checks, official } = meta(goal.minute);
    once([`key:${goal.id}`, `fp:${goal.fingerprint}`]);
    if (badName) {
      badNames++;
      return;
    }
    if (fame < opts.minFame) {
      belowFloor++;
      return;
    }
    rows.push({ key: it.key as string, goal, goal_id: goal.id, fingerprint: goal.fingerprint, tier: goal.tier, fame, sources: sources.slice(0, 12), checks, official });
  });
  return { rows, belowFloor, badNames };
}

/**
 * Writes the new candidates (inside the caller's transaction, unless `write` is false): a goal published anywhere
 * (now or ever) is skipped, and so is one already loaded (kept as it is). Returns what was, or would be, written.
 */
export async function loadCandidates(tx: Db, rows: readonly CandidateRow[], opts: { write: boolean }): Promise<{ fresh: CandidateRow[]; published: number; already: number; written: number }> {
  // Writing: the seeds' content lock from before the publication read through the insert, so no goal is published in
  // between and loaded anyway. A dry run stays read-only.
  if (opts.write) await tx`SELECT pg_advisory_xact_lock(hashtext(${MINUTO_CONTENT_LOCK}))`;
  const published = await publishedGoals(tx);
  const loaded = await tx<Array<{ key: string; goal_id: string; fingerprint: string }>>`SELECT key, goal_id, fingerprint FROM harness.minuto_candidates`;
  const have = new Set(loaded.flatMap((c) => [`k:${c.key}`, `id:${c.goal_id}`, `fp:${c.fingerprint}`]));
  const used = rows.filter((r) => published.ids.has(r.goal_id) || published.prints.has(r.fingerprint));
  const already = rows.filter((r) => !used.includes(r) && (have.has(`k:${r.key}`) || have.has(`id:${r.goal_id}`) || have.has(`fp:${r.fingerprint}`)));
  const fresh = rows.filter((r) => !used.includes(r) && !already.includes(r));
  let written = 0;
  if (opts.write) {
    for (let i = 0; i < fresh.length; i += 200) {
      const batch = fresh.slice(i, i + 200).map((r) => ({ ...r, goal: tx.json(r.goal as never), sources: tx.json(r.sources as never), official: tx.json(r.official as never) }));
      // Counted as written by the rows that went in (another loader may have written some meanwhile).
      written += (await tx`INSERT INTO harness.minuto_candidates ${tx(batch, 'key', 'goal', 'goal_id', 'fingerprint', 'tier', 'fame', 'sources', 'checks', 'official')} ON CONFLICT DO NOTHING RETURNING key`).length;
    }
  }
  return { fresh, published: used.length, already: already.length, written };
}
