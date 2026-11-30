import { logger } from '../../core/logger.js';
import type { sql } from '../../db/index.js';
import { parsePoolFile, writePoolWithin } from '../duel/duel.seed.js';
import { addDays, dayNumber } from '../minuto/minuto.days.js';
import { checkGoal, MINUTO_CONTENT_LOCK, parseDayFile, publishedKeys, seedDaysWithin } from '../minuto/minuto.seed.js';
import type { MinutoGoal } from '../minuto/minuto.goal.js';
import { normalizeAnswer } from '../pistas/pistas.normalize.js';

// The Day Builder for Minuto ("What Minute?"): a day is ten famous goals and the player guesses the minute of each.
// A round here is one goal. No agent writes a goal: each comes from harness.minuto_candidates (goals two sources
// already agree on, loaded from the private content store). Agents pick which candidates to use, the Fact Checker
// finds the minute on the official match centre without being shown ours, and the Localizer adds the names in the
// other languages. This file puts ready goals together into the next day, or moves them into the duel pool, each
// through the game's own seed. The goal and its minute are always taken from the candidate table, never from what an
// agent saved: from a round only the added names are used.

type Db = typeof sql;
export type Difficulty = 'easy' | 'medium' | 'hard';
const DIFFICULTIES: readonly Difficulty[] = ['easy', 'medium', 'hard'];

/** The difficulty of each of a day's ten goals, in order (easy first, as every stored day). Owner, 2026-11-30: 4/4/2. */
export const MINUTO_PATTERN: readonly Difficulty[] = ['easy', 'easy', 'easy', 'easy', 'medium', 'medium', 'medium', 'medium', 'hard', 'hard'];
export const MINUTO_PER_DAY: Record<Difficulty, number> = { easy: 4, medium: 4, hard: 2 };
/** A duel puts the goals of its two players' last 40 matches last: 41 deals (3 easy, 4 medium, 3 hard) leave a fresh one. */
export const MINUTO_POOL_MIN: Record<Difficulty, number> = { easy: 123, medium: 164, hard: 123 };
/** A day takes at most this many goals of one competition. */
const SAME_COMPETITION_MAX = 5;
/** One top-up moves at most this many goals: each one is a locked write on the pool. */
const POOL_AT_ONCE = 30;

/** The languages a goal's names are added in by the Localizer; es, en, ka and tr come with the candidate. */
export const ADDED_LOCALES = ['ru', 'pt', 'de', 'fr', 'el'] as const;
const NAME_MAX = 80;
type Named = 'home' | 'away' | 'scorer';
const NAMED: readonly Named[] = ['home', 'away', 'scorer'];

/** What the Fact Checker found on the official match centre (saved as the round's `checked.official`). */
export interface OfficialMinute {
  minute: { base: number; added: number };
  source: string;
  scorer: string;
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
  const c = (checked ?? {}) as { goal?: { id?: unknown; fingerprint?: unknown; minute?: { base?: unknown; added?: unknown } }; official?: Partial<OfficialMinute> };
  if (!c.goal || c.goal.id !== goal.id || c.goal.fingerprint !== goal.fingerprint) return fail('the checked goal is not its candidate');
  if (!sameMinute(c.goal.minute, goal.minute)) return fail('the checked minute is not the candidate\'s');
  if (!c.official || !sameMinute(c.official.minute, goal.minute) || typeof c.official.source !== 'string' || !/^https:\/\//.test(c.official.source)) {
    return fail('no official minute equal to the candidate\'s was recorded');
  }
  const l = (localized ?? {}) as Partial<Record<Named, Record<string, unknown>>>;
  const named = { home: { ...goal.home.name }, away: { ...goal.away.name }, scorer: { ...goal.scorer.name } };
  for (const who of NAMED) {
    for (const locale of ADDED_LOCALES) {
      const raw = l[who]?.[locale];
      const text = typeof raw === 'string' ? raw.trim() : '';
      if (!text || text.length > NAME_MAX) return fail(`the ${who === 'scorer' ? 'scorer' : `${who} team`} has no name in ${locale}, or one too long`);
      named[who][locale] = text;
    }
  }
  const merged = { ...goal, home: { ...goal.home, name: named.home }, away: { ...goal.away, name: named.away }, scorer: { ...goal.scorer, name: named.scorer } };
  // The seed's own check: the schema, and no public text that names the minute (a translated name could).
  const made = checkGoal(merged);
  if ('reason' in made) return fail(`the game's checks refused it: ${made.reason}`);
  return { ok: true, goal: made.goal };
}

/** `age`: the goal's place among the ready ones, oldest first. */
export type GoalCandidate = { row: GoalRow; goal: MinutoGoal; age: number };

const matchOf = (g: MinutoGoal) => `${g.date}|${normalizeAnswer(g.home.name.en)}|${normalizeAnswer(g.away.name.en)}`;
const scorerOf = (g: MinutoGoal) => normalizeAnswer(g.scorer.name.en);
const clash = (a: MinutoGoal, b: MinutoGoal) => matchOf(a) === matchOf(b) || scorerOf(a) === scorerOf(b);

/**
 * Pure: ten goals for one day in the day's order of difficulty, the oldest that fit: no two from the same match or by
 * the same scorer, at most `sameCompetitionMax` from one competition. `exhausted`: the search stopped at its step limit
 * before it could tell (then nothing may be concluded, and no goal is dropped for it).
 *
 * Places of one difficulty are filled as combinations (oldest first), never as orderings of the same goals, and the
 * difficulty with the fewest goals for its places is filled first, so a conflict is met early.
 */
export function searchMinutoDay(
  usable: ReadonlyMap<Difficulty, readonly GoalCandidate[]>, pattern: readonly Difficulty[] = MINUTO_PATTERN, sameCompetitionMax = SAME_COMPETITION_MAX,
): { picks: GoalCandidate[] | null; exhausted: boolean } {
  const places = DIFFICULTIES.map((d) => ({ d, n: pattern.filter((p) => p === d).length, list: usable.get(d) ?? [] }))
    .filter((p) => p.n > 0)
    .sort((a, b) => a.list.length / a.n - b.list.length / b.n);
  let steps = 0;
  let exhausted = false;
  const chosen = new Map<Difficulty, GoalCandidate[]>();
  const fits = (all: GoalCandidate[], c: GoalCandidate) =>
    !all.includes(c) && !all.some((p) => clash(p.goal, c.goal)) && all.filter((p) => p.goal.comp === c.goal.comp).length < sameCompetitionMax;
  const fill = (k: number, from: number, picked: GoalCandidate[], all: GoalCandidate[]): boolean => {
    if (k === places.length) return true;
    const place = places[k]!;
    if (picked.length === place.n) {
      chosen.set(place.d, picked);
      if (fill(k + 1, 0, [], all)) return true;
      chosen.delete(place.d);
      return false;
    }
    for (let i = from; i <= place.list.length - (place.n - picked.length); i++) {
      if (++steps > 200_000) {
        exhausted = true;
        return false;
      }
      const c = place.list[i]!;
      if (!fits(all, c)) continue;
      if (fill(k, i + 1, [...picked, c], [...all, c])) return true;
      if (exhausted) return false;
    }
    return false;
  };
  if (!fill(0, 0, [], [])) return { picks: null, exhausted };
  const taking = new Map<Difficulty, number>();
  const picks = pattern.map((d) => {
    const i = taking.get(d) ?? 0;
    taking.set(d, i + 1);
    return chosen.get(d)![i]!;
  });
  return { picks, exhausted: false };
}

/** Pure: the ten goals of searchMinutoDay, or null (no day, or none found within the step limit). */
export function pickMinutoDay(
  usable: ReadonlyMap<Difficulty, readonly GoalCandidate[]>, pattern: readonly Difficulty[] = MINUTO_PATTERN, sameCompetitionMax = SAME_COMPETITION_MAX,
): GoalCandidate[] | null {
  return searchMinutoDay(usable, pattern, sameCompetitionMax).picks;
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
async function usableGoals(tx: Db, ready: readonly GoalRow[], drop: (row: GoalRow, why: string) => Promise<void>): Promise<Map<Difficulty, GoalCandidate[]>> {
  const candidates = await candidatesOf(tx, ready);
  const published = await publishedGoals(tx);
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
  tx: Db, ready: GoalRow[], drop: (row: GoalRow, why: string) => Promise<void>, built: (day: string, number: number, rows: GoalRow[], substituted: number) => Promise<void>,
  opts: { substitute?: boolean } = {},
): Promise<string | null> {
  // The lock both Minuto seeds take (days and pool): nothing is published beside this day while it is compared.
  await tx`SELECT pg_advisory_xact_lock(hashtext(${MINUTO_CONTENT_LOCK}))`;
  const [last] = await tx<Array<{ day: string | null }>>`SELECT max(day)::text AS day FROM public.minuto_days`;
  if (!last?.day) return null;
  const next = addDays(last.day, 1);
  const usable = await usableGoals(tx, ready, drop);
  const remove = (bad: GoalCandidate) => {
    const list = usable.get(bad.row.difficulty)!;
    list.splice(list.indexOf(bad), 1);
  };
  for (let attempt = 0; attempt < 24; attempt++) {
    // Once easy has run out, medium goals may fill the easy places (after every easy goal still waiting).
    const places = withSubstitutes(usable, opts.substitute === true);
    // The competition mix is a preference: when it is all that stands in the way of a day, it gives way.
    const first = searchMinutoDay(places);
    const second = first.picks ? first : searchMinutoDay(places, MINUTO_PATTERN, MINUTO_PATTERN.length);
    const picks = second.picks;
    // A search that ran out of steps proves nothing: no goal is dropped for it, the day waits for the next round.
    if (!picks && (first.exhausted || second.exhausted)) {
      logger.warn({ day: next }, 'Minuto day search stopped at its step limit');
      return null;
    }
    if (!picks) {
      const count = (d: Difficulty) => usable.get(d)!.length;
      const short = opts.substitute
        ? count('hard') < MINUTO_PER_DAY.hard || count('medium') < MINUTO_PER_DAY.medium || count('easy') + count('medium') < MINUTO_PER_DAY.easy + MINUTO_PER_DAY.medium
        : DIFFICULTIES.some((d) => count(d) < MINUTO_PER_DAY[d]);
      if (short) return null;
      // Enough goals, but they cannot share a day (the same match or scorer again and again): waiting would never
      // end, and they would fill the room new goals are ordered into. The newest that shares a match or a scorer goes.
      const all = [...usable.values()].flat();
      const alike = all.filter((c) => all.some((o) => o !== c && clash(o.goal, c.goal))).sort((a, b) => a.age - b.age);
      const newest = alike[alike.length - 1];
      if (!newest) return null;
      await drop(newest.row, 'it shares a match or a scorer with the other goals waiting, so no day could take them all');
      remove(newest);
      continue;
    }
    let parsed;
    try {
      parsed = parseDayFile(next, { day: next, number: dayNumber(next), goals: picks.map((p) => p.goal) });
    } catch (err) {
      // The seed's messages name positions and fields only, never a minute.
      const message = err instanceof Error ? err.message : 'refused';
      const at = /goal (\d+)/.exec(message);
      if (!at) throw err;
      const bad = picks[Number(at[1]) - 1]!;
      await drop(bad.row, `the game's checks refused it: ${message.replace(/^[^:]*: /, '').replace(/^goal \d+:? ?/, '')}`);
      remove(bad);
      continue;
    }
    // Stored on this connection, inside this transaction: the day and the rounds it was built from, together or not at all.
    await seedDaysWithin(tx as never, [parsed], { dryRun: false, allowCorrection: false, allowPoolOverlap: false, append: true });
    // How many easy places a medium goal took: the day says so in its event.
    const substituted = picks.filter((p, i) => MINUTO_PATTERN[i] === 'easy' && p.goal.tier !== 'easy').length;
    await built(next, parsed.number, picks.map((p) => p.row), substituted);
    return next;
  }
  return null;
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
 * Pure: the goals a day may take, by the place they fill. With `substitute` (owner, 2026-11-30: once easy has run out),
 * medium goals may also fill easy places, after every easy goal; a goal still fills one place at most.
 */
export function withSubstitutes(usable: ReadonlyMap<Difficulty, readonly GoalCandidate[]>, substitute: boolean): Map<Difficulty, GoalCandidate[]> {
  const out = new Map<Difficulty, GoalCandidate[]>(DIFFICULTIES.map((d) => [d, [...(usable.get(d) ?? [])]]));
  if (substitute) out.set('easy', [...(usable.get('easy') ?? []), ...(usable.get('medium') ?? [])]);
  return out;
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

/** Pure: how many goals of each difficulty the enabled pool lacks against its minimum. */
export function poolShort(enabled: Partial<Record<Difficulty, number>>, min: Partial<Record<Difficulty, number>>): Record<Difficulty, number> {
  const out = { easy: 0, medium: 0, hard: 0 };
  for (const d of DIFFICULTIES) out[d] = Math.max(0, Math.floor(Number(min[d] ?? 0)) - Math.floor(Number(enabled[d] ?? 0)));
  return out;
}

/** The enabled Minuto duel-pool goals, by difficulty. */
export async function poolCounts(db: Db): Promise<Record<Difficulty, number>> {
  const out = { easy: 0, medium: 0, hard: 0 };
  const [pool] = await db<Array<{ present: boolean }>>`SELECT to_regclass('public.duel_pool') IS NOT NULL AS present`;
  if (!pool?.present) return out;
  const rows = await db<Array<{ difficulty: string; n: number }>>`SELECT difficulty, count(*)::int AS n FROM public.duel_pool WHERE game = 'minuto' AND enabled GROUP BY 1`;
  for (const r of rows) if ((DIFFICULTIES as readonly string[]).includes(r.difficulty)) out[r.difficulty as Difficulty] = r.n;
  return out;
}

/**
 * Moves ready goals into the duel pool where a difficulty is below its minimum, inside the caller's transaction (which
 * holds the builder's lock). Returns the rounds moved. The pool seed re-checks, under the same content lock, that no
 * goal is on a daily day.
 */
export async function minutoPoolTopUp(
  tx: Db, ready: GoalRow[], min: Partial<Record<Difficulty, number>>, reserve: Record<Difficulty, number>,
  drop: (row: GoalRow, why: string) => Promise<void>, pooled: (rows: GoalRow[]) => Promise<void>,
): Promise<GoalRow[]> {
  await tx`SELECT pg_advisory_xact_lock(hashtext(${MINUTO_CONTENT_LOCK}))`;
  const short = poolShort(await poolCounts(tx), min);
  if (DIFFICULTIES.every((d) => short[d] === 0)) return [];
  const usable = await usableGoals(tx, ready.filter((r) => short[r.difficulty] > 0), drop);
  const picks: GoalCandidate[] = [];
  // The oldest of each difficulty are kept for the days still to be built (`reserve`); the pool takes the rest.
  for (const d of DIFFICULTIES) picks.push(...usable.get(d)!.slice(Math.max(0, reserve[d])).slice(0, short[d]));
  const moving = picks.slice(0, POOL_AT_ONCE);
  if (moving.length === 0) return [];
  await writePoolWithin(tx as never, 'minuto', parsePoolFile('minuto', { game: 'minuto', items: moving.map((p) => p.goal) }));
  const rows = moving.map((p) => p.row);
  await pooled(rows);
  return rows;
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

/**
 * The most famous candidates of each difficulty that are not planned yet and not published anywhere: what the planner
 * chooses from. `want`: how many of each are asked for; up to three times as many are offered.
 */
export async function planCandidates(tx: Db, want: Record<Difficulty, number>): Promise<Record<Difficulty, PlanCandidate[]>> {
  const out: Record<Difficulty, PlanCandidate[]> = { easy: [], medium: [], hard: [] };
  // A goal is planned once, ever; one dropped only because a job gave up (an outage, not a verdict) may be planned again.
  const rows = await tx<Array<{ key: string; tier: Difficulty; goal_id: string; fingerprint: string }>>`
    SELECT c.key, c.tier, c.goal_id, c.fingerprint FROM harness.minuto_candidates c
     WHERE NOT EXISTS (
       SELECT 1 FROM harness.day_rounds r WHERE r.game = 'minuto' AND r.subject_key = c.key AND NOT (r.status = 'dropped' AND r.note LIKE '% gave up: %'))
     ORDER BY c.fame DESC, c.key`;
  const published = await publishedGoals(tx);
  const fresh = rows.filter((r) => !published.ids.has(r.goal_id) && !published.prints.has(r.fingerprint));
  if (fresh.length === 0) return out;
  // Goals on their way already: a goal from the same match or by the same scorer would not fit beside them in a day.
  const open = await tx<Array<{ goal: MinutoGoal }>>`
    SELECT c.goal FROM harness.day_rounds r JOIN harness.minuto_candidates c ON c.key = r.subject_key
     WHERE r.game = 'minuto' AND r.status IN ('planned', 'written', 'checked', 'localized', 'ready')`;
  const busy = new Set(open.flatMap((o) => [`m:${matchOf(o.goal)}`, `s:${scorerOf(o.goal)}`]));
  const cards = await tx<Array<{ key: string; tier: Difficulty; goal: MinutoGoal }>>`
    SELECT key, tier, goal FROM harness.minuto_candidates WHERE key = ANY(${fresh.map((r) => r.key)}::text[]) ORDER BY fame DESC, key`;
  for (const c of cards) {
    const d = c.tier;
    if (want[d] <= 0 || out[d].length >= Math.max(want[d] * 3, want[d] + 5)) continue;
    const g = c.goal;
    const marks = [`m:${matchOf(g)}`, `s:${scorerOf(g)}`];
    // One goal per match and per scorer on offer, and none beside a goal already on its way.
    if (marks.some((m) => busy.has(m))) continue;
    for (const m of marks) busy.add(m);
    out[d].push({ key: c.key, tier: d, subject: `${g.scorer.name.en}: ${g.home.name.en} v ${g.away.name.en}, ${g.date}`.slice(0, 120), line: goalLine(g) });
  }
  return out;
}

/** How many candidates of each difficulty are still unplanned (published ones included: they are skipped when offered). */
export async function candidatesLeft(db: Db): Promise<Record<Difficulty, number>> {
  const out = { easy: 0, medium: 0, hard: 0 };
  const [table] = await db<Array<{ present: boolean }>>`SELECT to_regclass('harness.minuto_candidates') IS NOT NULL AS present`;
  if (!table?.present) return out;
  const rows = await db<Array<{ tier: Difficulty; n: number }>>`
    SELECT c.tier, count(*)::int AS n FROM harness.minuto_candidates c
     WHERE NOT EXISTS (SELECT 1 FROM harness.day_rounds r WHERE r.game = 'minuto' AND r.subject_key = c.key AND NOT (r.status = 'dropped' AND r.note LIKE '% gave up: %'))
     GROUP BY 1`;
  for (const r of rows) out[r.tier] = r.n;
  return out;
}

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
 * goal or a minute). `minFame`: items below it are left out (counted in `belowFloor`).
 */
export function parseCandidates(raw: unknown, opts: { minFame: number }): { rows: CandidateRow[]; belowFloor: number } {
  const file = (raw ?? {}) as { game?: unknown; items?: unknown };
  if (file.game !== 'minuto') throw new Error('candidates file game must be "minuto"');
  if (!Array.isArray(file.items) || file.items.length === 0) throw new Error('candidates file needs a non-empty items array');
  const seen = new Set<string>();
  const rows: CandidateRow[] = [];
  let belowFloor = 0;
  file.items.forEach((item: unknown, i: number) => {
    const fail = (why: string): never => { throw new Error(`item ${i}: ${why}`); };
    const it = (item ?? {}) as { key?: unknown; goal?: unknown; fame?: unknown; sources?: unknown; checks?: unknown; official?: unknown };
    const checked = checkGoal(it.goal);
    if ('reason' in checked) return fail(checked.reason);
    const goal = checked.goal;
    if (typeof it.key !== 'string' || it.key !== goal.id.replace(/-/g, '') || !/^[a-z0-9]{2,120}$/.test(it.key)) fail('key must be the goal id without hyphens');
    const fame = typeof it.fame === 'number' && Number.isFinite(it.fame) ? it.fame : fail('fame must be a number');
    const sources = Array.isArray(it.sources) && it.sources.every((s) => typeof s === 'string' && /^https:\/\/\S+$/.test(s) && s.length <= 1000) ? (it.sources as string[]) : fail('sources must be https pages');
    const checks = Array.isArray(it.checks) && it.checks.every((s) => typeof s === 'string' && /^[a-z_]{2,40}$/.test(s)) ? (it.checks as string[]) : fail('checks must be source names');
    // A candidate is a goal two sources agree on: the file names them.
    if (new Set(checks).size < 2) fail('checks must name the two sources that agree on the goal');
    if (sources.length === 0) fail('sources must give at least one page');
    // Two sources were wrong together on ~0.4% of the goals checked officially: a candidate needs the official minute.
    const o = (it.official ?? {}) as { minute?: { base?: unknown; added?: unknown }; source?: unknown; data?: unknown; method?: unknown };
    if (!sameMinute(o.minute, goal.minute)) fail('no official minute equal to the goal\'s');
    if (typeof o.source !== 'string' || !/^https:\/\/\S+$/.test(o.source) || o.source.length > 1000) fail('the official minute has no page');
    const official = {
      minute: { base: goal.minute.base, added: goal.minute.added }, source: o.source as string,
      ...(typeof o.data === 'string' && /^https:\/\/\S+$/.test(o.data) ? { data: o.data.slice(0, 1000) } : {}),
      ...(typeof o.method === 'string' ? { method: o.method.slice(0, 200) } : {}),
    };
    for (const k of [`key:${goal.id}`, `fp:${goal.fingerprint}`]) {
      if (seen.has(k)) fail('the same goal twice');
      seen.add(k);
    }
    if (fame < opts.minFame) {
      belowFloor++;
      return;
    }
    rows.push({ key: it.key as string, goal, goal_id: goal.id, fingerprint: goal.fingerprint, tier: goal.tier, fame, sources: sources.slice(0, 12), checks, official });
  });
  return { rows, belowFloor };
}

/**
 * Writes the new candidates (inside the caller's transaction, unless `write` is false): a goal published anywhere
 * (now or ever) is skipped, and so is one already loaded (kept as it is). Returns what was, or would be, written.
 */
export async function loadCandidates(tx: Db, rows: readonly CandidateRow[], opts: { write: boolean }): Promise<{ fresh: CandidateRow[]; published: number; already: number }> {
  const published = await publishedGoals(tx);
  const loaded = await tx<Array<{ key: string; goal_id: string; fingerprint: string }>>`SELECT key, goal_id, fingerprint FROM harness.minuto_candidates`;
  const have = new Set(loaded.flatMap((c) => [`k:${c.key}`, `id:${c.goal_id}`, `fp:${c.fingerprint}`]));
  const used = rows.filter((r) => published.ids.has(r.goal_id) || published.prints.has(r.fingerprint));
  const already = rows.filter((r) => !used.includes(r) && (have.has(`k:${r.key}`) || have.has(`id:${r.goal_id}`) || have.has(`fp:${r.fingerprint}`)));
  const fresh = rows.filter((r) => !used.includes(r) && !already.includes(r));
  if (opts.write) {
    for (let i = 0; i < fresh.length; i += 200) {
      const batch = fresh.slice(i, i + 200).map((r) => ({ ...r, goal: tx.json(r.goal as never), sources: tx.json(r.sources as never), official: tx.json(r.official as never) }));
      await tx`INSERT INTO harness.minuto_candidates ${tx(batch, 'key', 'goal', 'goal_id', 'fingerprint', 'tier', 'fame', 'sources', 'checks', 'official')} ON CONFLICT DO NOTHING`;
    }
  }
  return { fresh, published: used.length, already: already.length };
}
