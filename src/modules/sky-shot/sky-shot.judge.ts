import { skyFact } from '../open-answers/career-facts.js';
import type { Sql } from 'postgres';
import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { takeCheck, type CheckStep } from '../open-answers/open-answers.budget.js';
import { checksEnabled, deepSearch, recall, type Check, type OpenQuestion, type Reading } from '../open-answers/open-answers.check.js';
import { onSeat } from '../open-answers/open-answers.seat.js';
import { currentFootballerNames, identityOf, namesPending, namesSomeoneElseThan } from '../footballers/footballers.names.js';
import { normalizeAnswer } from '../pistas/pistas.normalize.js';
import { answerKey, looksLike, misspells, type Matcher } from './sky-shot.match.js';
import { isPeople, type SkyShotPrompt, type Verdict } from './sky-shot.rules.js';
import { asksWhichClub } from './sky-shot.which-club.js';

/**
 * The Sky Shot judge. The stored list of a question answers at once; a typed answer it does not know (a spelling in
 * another script, an answer nobody listed) is checked by a model, once: the verdict is stored (sky_shot_judgements),
 * every later player who types the same gets it at once, and HQ reviews it. The model first says what it knows; when
 * it is not sure and the question is open, one web search follows. In the daily game no player waits for that search:
 * `judgeNow` says 'later' and the search runs in the background (sky-shot.lookups.ts, `settleLater`). The Monday show
 * does the same with its own store and its own background check (wl-sky-late.ts). A question with a finite list
 * only ever accepts what the list holds: there the judge says which stored answer was meant, and a "fits" for anything
 * else is kept for HQ as a possible gap in the list.
 */
/**
 * `searched`: a web search read it; an unsure verdict without one is only the model's doubt, and a search may still
 * settle it. `pending`: nobody in HQ has decided it.
 */
export interface StoredJudgement { fits: boolean; name: string | null; tier: number | null; answerId: string | null; unsure: boolean; searched?: boolean; pending?: boolean }
/** `counted`: this player was already counted (the stored doubt they read); otherwise storing counts them. */
export interface NewJudgement extends StoredJudgement { typed: string; refused: boolean; searched: boolean; source: string | null; model: string; counted?: boolean }

export interface JudgementStore {
  get(questionId: string, key: string): Promise<StoredJudgement | null>;
  /**
   * Stores a first verdict; an earlier one for the same text stays and is what comes back, except the model's doubt
   * (unsure, no search, nobody in HQ decided it), which a searched verdict replaces. An accepted answer the list does not
   * hold is judged once, however it is spelled: a new spelling takes the verdict that stands on its name (`standing`), or
   * a search's brings the earlier ones to its own (`outranks`).
   */
  put(questionId: string, key: string, row: NewJudgement): Promise<StoredJudgement>;
  /** The stored verdict, when nobody typed it just now: no player is counted. */
  peek?(questionId: string, key: string): Promise<StoredJudgement | null>;
  /** The verdict that stands on the answer of this name (`standing`), whatever spelling brought it up; null when there is none. */
  named(questionId: string, name: string): Promise<StoredJudgement | null>;
  /** A stored "no" was not said, for the text is only a word of a club's name (sky-shot.which-club.ts). */
  overtaken?(questionId: string, key: string): Promise<void>;
  /** One more player typed it (one who waited for another player's check). */
  touch(questionId: string, key: string): Promise<void>;
}

type Row = { fits: boolean; name: string | null; tier: number | null; answer_id: string | null; unsure: boolean; searched: boolean; review: string };
const stored = (row: Row): StoredJudgement => ({ fits: row.fits, name: row.name, tier: row.tier, answerId: row.answer_id, unsure: row.unsure, searched: row.searched, pending: row.review === 'pending' });

type NamedRow = Row & { key: string; name: string };
const namedRows = (db: Sql, questionId: string) => db`
  SELECT key, fits, name, tier, answer_id, unsure, searched, review FROM sky_shot_judgements
  WHERE question_id = ${questionId} AND name IS NOT NULL AND answer_id IS NULL ORDER BY created_at`;

const rank = (row: StoredJudgement): number => (row.pending === false ? 2 : row.searched ? 1 : 0);
/** A verdict that settles the answer over the one that stood: only a search does, over what a model said from memory. */
export const outranks = (row: Pick<StoredJudgement, 'unsure' | 'searched'>, stands: StoredJudgement): boolean => !row.unsure && row.searched === true && rank(stands) === 0;
/**
 * Whether a verdict holds for every spelling of its answer. A "no" from the model's memory does not: it covers only the
 * text it was given for, and another spelling is judged on its own (once, like any new text).
 */
export const coversAll = (row: StoredJudgement): boolean => !row.unsure && (row.fits || rank(row) > 0);
/** The verdict that stands among those on one answer: HQ's, else a search's, else the first "yes". */
export const standing = (rows: readonly StoredJudgement[]): StoredJudgement | null =>
  rows.filter(coversAll).reduce<StoredJudgement | null>((best, row) => (best && rank(best) >= rank(row) ? best : row), null);

export const judgementStore: JudgementStore = {
  async get(questionId, key) {
    const [row] = await sql<Row[]>`
      UPDATE sky_shot_judgements SET asked = asked + 1 WHERE question_id = ${questionId} AND key = ${key}
      RETURNING fits, name, tier, answer_id, unsure, searched, review`;
    return row ? stored(row) : null;
  },
  async peek(questionId, key) {
    const [row] = await sql<Row[]>`
      SELECT fits, name, tier, answer_id, unsure, searched, review FROM sky_shot_judgements WHERE question_id = ${questionId} AND key = ${key}`;
    return row ? stored(row) : null;
  },
  async put(questionId, key, row) {
    if (!row.name || row.answerId) return insert(sql as unknown as Sql, questionId, key, row);
    const name = answerKey(row.name);
    return sql.begin(async (transaction) => {
      const tx = transaction as unknown as Sql;
      // Two spellings of one new answer, stored at the same moment, must get one verdict and one rarity.
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`sky-shot-accepted|${questionId}`}))`;
      const same = (await tx<NamedRow[]>`${namedRows(tx, questionId)}`).filter((a) => a.key !== key && answerKey(a.name) === name);
      const stands = standing(same.map(stored));
      if (stands && !outranks(row, stands)) {
        return insert(tx, questionId, key, { ...row, fits: stands.fits, tier: stands.tier, unsure: false, searched: row.searched || stands.searched === true, refused: row.refused && stands.fits });
      }
      const tier = stands?.fits ? stands.tier : row.tier;
      const saved = await insert(tx, questionId, key, { ...row, tier: row.fits ? tier : null });
      const older = coversAll(saved) ? same.filter((a) => a.review === 'pending' && (a.unsure || (rank(saved) > 0 && a.fits !== saved.fits))).map((a) => a.key) : [];
      if (older.length > 0) {
        await tx`
          UPDATE sky_shot_judgements SET fits = ${saved.fits}, tier = ${saved.tier}, unsure = false, searched = searched OR ${row.searched}, refused = ${row.refused}
          WHERE question_id = ${questionId} AND key = ANY(${older}) AND review = 'pending'`;
      }
      return saved;
    }) as Promise<StoredJudgement>;
  },
  async named(questionId, name) {
    const rows = await sql<NamedRow[]>`${namedRows(sql as unknown as Sql, questionId)}`;
    return standing(rows.filter((a) => answerKey(a.name) === answerKey(name)).map(stored));
  },
  async overtaken(questionId, key) {
    await sql`UPDATE sky_shot_judgements SET overtaken = overtaken + 1 WHERE question_id = ${questionId} AND key = ${key}`;
  },
  async touch(questionId, key) {
    await sql`UPDATE sky_shot_judgements SET asked = asked + 1 WHERE question_id = ${questionId} AND key = ${key}`;
  },
};

/**
 * One statement, so it is decided under the row's lock. A doubt nobody in HQ decided gives way: any doubt to a reading
 * of a listed answer (the list is reviewed), the model's doubt (not searched) to a searched verdict, a searched doubt to
 * a search that settles it (from another server, say). Anything else keeps the first verdict. Every player is counted once, whichever write they made.
 */
async function insert(db: Sql, questionId: string, key: string, row: NewJudgement): Promise<StoredJudgement> {
  const counted = row.counted ? 0 : 1;
  const [saved] = await db<Row[]>`
    INSERT INTO sky_shot_judgements AS j (question_id, key, typed, fits, name, tier, answer_id, refused, unsure, searched, source_url, model)
    VALUES (${questionId}, ${key}, ${row.typed}, ${row.fits}, ${row.name}, ${row.tier}, ${row.answerId}, ${row.refused}, ${row.unsure}, ${row.searched}, ${row.source}, ${row.model})
    ON CONFLICT (question_id, key) DO UPDATE SET
      fits = CASE WHEN (j.unsure AND j.review = 'pending' AND ((EXCLUDED.searched AND (NOT j.searched OR NOT EXCLUDED.unsure)) OR (EXCLUDED.fits AND EXCLUDED.answer_id IS NOT NULL))) THEN EXCLUDED.fits ELSE j.fits END,
      name = CASE WHEN (j.unsure AND j.review = 'pending' AND ((EXCLUDED.searched AND (NOT j.searched OR NOT EXCLUDED.unsure)) OR (EXCLUDED.fits AND EXCLUDED.answer_id IS NOT NULL))) THEN EXCLUDED.name ELSE j.name END,
      tier = CASE WHEN (j.unsure AND j.review = 'pending' AND ((EXCLUDED.searched AND (NOT j.searched OR NOT EXCLUDED.unsure)) OR (EXCLUDED.fits AND EXCLUDED.answer_id IS NOT NULL))) THEN EXCLUDED.tier ELSE j.tier END,
      answer_id = CASE WHEN (j.unsure AND j.review = 'pending' AND ((EXCLUDED.searched AND (NOT j.searched OR NOT EXCLUDED.unsure)) OR (EXCLUDED.fits AND EXCLUDED.answer_id IS NOT NULL))) THEN EXCLUDED.answer_id ELSE j.answer_id END,
      refused = CASE WHEN (j.unsure AND j.review = 'pending' AND ((EXCLUDED.searched AND (NOT j.searched OR NOT EXCLUDED.unsure)) OR (EXCLUDED.fits AND EXCLUDED.answer_id IS NOT NULL))) THEN EXCLUDED.refused ELSE j.refused END,
      unsure = CASE WHEN (j.unsure AND j.review = 'pending' AND ((EXCLUDED.searched AND (NOT j.searched OR NOT EXCLUDED.unsure)) OR (EXCLUDED.fits AND EXCLUDED.answer_id IS NOT NULL))) THEN EXCLUDED.unsure ELSE j.unsure END,
      source_url = CASE WHEN (j.unsure AND j.review = 'pending' AND ((EXCLUDED.searched AND (NOT j.searched OR NOT EXCLUDED.unsure)) OR (EXCLUDED.fits AND EXCLUDED.answer_id IS NOT NULL))) THEN EXCLUDED.source_url ELSE j.source_url END,
      model = CASE WHEN (j.unsure AND j.review = 'pending' AND ((EXCLUDED.searched AND (NOT j.searched OR NOT EXCLUDED.unsure)) OR (EXCLUDED.fits AND EXCLUDED.answer_id IS NOT NULL))) THEN EXCLUDED.model ELSE j.model END,
      searched = j.searched OR (EXCLUDED.searched AND (j.unsure AND j.review = 'pending' AND ((EXCLUDED.searched AND (NOT j.searched OR NOT EXCLUDED.unsure)) OR (EXCLUDED.fits AND EXCLUDED.answer_id IS NOT NULL)))),
      asked = j.asked + ${counted}
    RETURNING fits, name, tier, answer_id, unsure, searched, review`;
  return stored(saved);
}

/**
 * Today's checks are split: a ranked game is never turned away because guests, archive days or the learner used them up.
 */
export type CheckPool = 'ranked' | 'practice' | 'learning';
const SHARE: Record<CheckPool, number> = { ranked: 0.6, practice: 0.3, learning: 0.1 };
const POOLS = Object.keys(SHARE) as CheckPool[];
export const takeFrom = (pool: CheckPool, step: CheckStep): Promise<boolean> => takeCheck(`sky_shot_${pool}`, step, SHARE[pool]);

export interface JudgeOptions {
  pool: CheckPool;
  /** The longest this player waits; less than a model needs (MIN_ASK_MS) and only a stored verdict answers. */
  waitMs: number;
  /** Called when a model is asked for this answer (its allowance taken); not for a stored or shared verdict. */
  admitted?: () => void;
}
export interface JudgeDeps {
  store: JudgementStore;
  recall: Check;
  search: Check;
  /** The longest a background search may take (SEARCH_MS when not given). */
  searchMs?: number;
  enabled: () => boolean;
  take: (step: CheckStep, pool: CheckPool) => Promise<boolean>;
}
const live: JudgeDeps = {
  store: judgementStore, recall, search: deepSearch, searchMs: 45_000, enabled: checksEnabled, take: (step, pool) => takeFrom(pool, step),
};

/** Nobody waits for a search past `waitMs`; it may still finish and be stored. */
const SEARCH_MS = 25_000;
/** Less time than this is not worth waiting for a search. */
const MIN_WAIT_MS = 250;
/** A search on the subscription takes 7 to 9 seconds: with less than this left it goes on without the player, for whoever types the answer next. */
const SEAT_SEARCH_MS = 7_000;
/** The longest a player of the daily game waits for a verdict: what the model knows comes within 4 seconds 96 times in 100. */
export const NOW_WAIT_MS = 4_000;
/** What the model knows, however long the player waits for it: asked once, the background check goes on with its answer. */
const RECALL_LATER_MS = 15_000;
/** Less time than this and the model is not asked at all. */
const MIN_ASK_MS = 1_500;

/**
 * A stored verdict as the rules take it: against the list as it is now (a merged answer is found by its id or its
 * name). Null for one nobody could settle: every player hears the same, "could not be confirmed".
 */
export function storedVerdict(prompt: SkyShotPrompt, matcher: Matcher, row: StoredJudgement): Verdict | null {
  if (row.unsure && prompt.open) return null;
  if (!row.fits || !row.name) return { fits: false };
  const byId = row.answerId ? prompt.answers.findIndex((a) => a.id === row.answerId) : -1;
  const index = byId !== -1 ? byId : matcher.identify(row.name);
  if (index !== null) return { fits: true, answer: index, name: row.name, tier: prompt.answers[index].tier };
  return prompt.open ? { fits: true, answer: null, name: row.name, tier: row.tier ?? 2 } : { fits: false };
}

/**
 * What answers without a model: what a person in HQ decided, then the listed person the shared reader takes the text for,
 * then an earlier check. The reader is not asked about a text a check read as somebody else, who may be no footballer at all.
 */
export function knownVerdict(prompt: SkyShotPrompt, matcher: Matcher, typed: string, row: StoredJudgement | null): Verdict | null {
  const decided = row !== null && (row.pending === false || row.fits);
  const somebodyElse = !!row?.name && matcher.identify(row.name) === null;
  const read = decided || somebodyElse ? null : matcher.read(typed);
  if (read !== null) return { fits: true, answer: read, name: prompt.answers[read].name.en ?? typed, tier: prompt.answers[read].tier };
  return row ? storedVerdict(prompt, matcher, row) : null;
}

/** The model's doubt, which no search and nobody in HQ settled: a search still may. */
export const isDoubt = (prompt: SkyShotPrompt, row: StoredJudgement): boolean => row.unsure && row.searched === false && row.pending !== false && prompt.open;

/** What our own career records say (a trial on staging); null when they say nothing in time. */
async function careerFact(prompt: SkyShotPrompt, matcher: Matcher, typed: string, left: number): Promise<Verdict | null> {
  if (config.NODE_ENV !== 'staging' || config.FOOTBALL_CAREER_PILOT !== 'on' || left < MIN_WAIT_MS || matcher.find(typed) !== null) return null;
  return within(skyFact(sql, prompt, typed).catch(() => null), Math.min(400, left));
}

/** Players of one pool who type the same new answer at the same moment, and its background check, share one question to the model (in this process). */
const askingNow = new Map<string, Promise<Verdict | null | 'later'>>();
const askingKey = (prompt: SkyShotPrompt, key: string, pool: CheckPool): string => `${prompt.id}|${key}|${pool}`;

/** Null can also mean that somebody else's doubt of the same answer was stored first: that one still wants its search. */
async function leftOpen(prompt: SkyShotPrompt, key: string, deps: JudgeDeps): Promise<boolean> {
  const row = await (deps.store.peek ? deps.store.peek(prompt.id, key) : deps.store.get(prompt.id, key));
  return row !== null && isDoubt(prompt, row);
}

/**
 * The daily game's verdict while the player waits: the stored one, or what the model knows. 'later': a search has to
 * settle it, or the model was too slow; the player goes on. Null: nobody can (it was searched already, or no check is
 * left for this answer). 'which': only a part of a club's name; the player is asked for all of it, and nothing is stored.
 */
export async function judgeNow(prompt: SkyShotPrompt, matcher: Matcher, typed: string, opts: JudgeOptions, deps: JudgeDeps = live): Promise<Verdict | null | 'later' | 'which'> {
  const started = Date.now();
  const key = answerKey(typed);
  if (!key) return { fits: false };
  const known = await deps.store.get(prompt.id, key);
  const sure = knownVerdict(prompt, matcher, typed, known);
  if (sure?.fits) return sure;
  const left = () => opts.waitMs - (Date.now() - started);
  const mayAsk = left() >= MIN_ASK_MS && deps.enabled();
  // Before what a model once said of it, never over what a person in HQ decided. It uses up one of the player's checks, as
  // asking a model would: what it tells of the list is told four times a question at most.
  if (mayAsk && known?.pending !== false && asksWhichClub(prompt, matcher, typed, known?.name)) {
    opts.admitted?.();
    // The stored "no" stays as it is; HQ can count how often it was not said.
    if (known && !known.unsure) void deps.store.overtaken?.(prompt.id, key).catch(() => undefined);
    return 'which';
  }
  if (known) {
    if (!mayAsk || !isDoubt(prompt, known)) return storedVerdict(prompt, matcher, known);
    opts.admitted?.();
    return 'later';
  }
  const fact = await careerFact(prompt, matcher, typed, left());
  if (fact) return fact;
  if (!mayAsk) return null;
  const flight = askingKey(prompt, key, opts.pool);
  const shared = askingNow.get(flight);
  let work = shared;
  if (work) {
    // This player is counted once the verdict is stored.
    void work.then(() => deps.store.touch(prompt.id, key)).catch(() => undefined);
  } else {
    work = askNow(prompt, matcher, typed, key, opts, deps).finally(() => askingNow.delete(flight));
    askingNow.set(flight, work);
  }
  // Too slow for this player, the question still ends and its answer is stored: the background check waits for it.
  const said = await within(work.then((verdict) => ({ verdict })), left());
  if (said) return said.verdict;
  // Its own question, also when the allowance is slower than the player: it uses up a check of the kick.
  if (!shared) opts.admitted?.();
  return 'later';
}

async function askNow(prompt: SkyShotPrompt, matcher: Matcher, typed: string, key: string, opts: JudgeOptions, deps: JudgeDeps): Promise<Verdict | null | 'later'> {
  if (!(await deps.take('recall', opts.pool))) return null;
  opts.admitted?.();
  const said = await fromMemory(prompt, matcher, typed, key, RECALL_LATER_MS, deps, () => false);
  const later = () => (deps.enabled() ? 'later' as const : null);
  if (said && 'verdict' in said) return said.verdict ?? (await leftOpen(prompt, key, deps) ? later() : null);
  // The doubt is stored: whoever types the same next does not wait for the model again.
  const stands = said && await saveReading(prompt, matcher, typed, key, said.doubt, false, false, deps);
  return stands ?? later();
}

/**
 * Settles an answer nobody waits for: the model's memory when it was never asked, then one search. Null when it could
 * not be done now (no check left, the checker is busy or gone); `verdict` null: it was searched and stays open.
 */
export async function settleLater(prompt: SkyShotPrompt, matcher: Matcher, typed: string, pool: CheckPool, deps: JudgeDeps = live): Promise<{ verdict: Verdict | null } | null> {
  const key = answerKey(typed);
  // The question the player did not wait for may still be on its way. Without an answer from it: not now (a second question beside
  // it would count twice, and the two together could outlast the lease).
  const running = askingNow.get(askingKey(prompt, key, pool));
  if (running) await within(running.catch(() => null), RECALL_LATER_MS);
  const known = await (deps.store.peek ? deps.store.peek(prompt.id, key) : deps.store.get(prompt.id, key));
  if (known && !isDoubt(prompt, known)) return { verdict: storedVerdict(prompt, matcher, known) };
  if (!known && running) return null;
  if (!known) {
    if (!deps.enabled() || !(await deps.take('recall', pool))) return null;
    const said = await fromMemory(prompt, matcher, typed, key, RECALL_LATER_MS, deps, () => false);
    if (!said) return null;
    if ('doubt' in said) await saveReading(prompt, matcher, typed, key, said.doubt, false, false, deps);
    else if (said.verdict || !(await leftOpen(prompt, key, deps))) return said;
  }
  if (!deps.enabled() || !(await deps.take('search', pool))) return null;
  const found = await deps.search(questionOf(prompt), typed, deps.searchMs ?? SEARCH_MS);
  if (!found) return null;
  return { verdict: await saveReading(prompt, matcher, typed, key, plausible(prompt, matcher, typed, found), true, true, deps) };
}

const inFlight = new Map<string, Promise<Verdict | null>>();
/**
 * `ran`: the search was admitted (its pool had one left, in time); one turned away decides nothing for anyone else.
 * `joined`: the caller waited for another player's search.
 */
type Searched = { ran: boolean; verdict: Verdict | null; joined?: boolean };
const searching = new Map<string, Promise<Searched>>();
const NOT_RUN: Searched = { ran: false, verdict: null };
/** Loses every race. */
const never = (): Promise<never> => new Promise(() => undefined);
/** How long a player waits for a search: not at all for one that cannot end in time, unless it is already under way. */
const searchWait = (flight: string, left: number): number => (onSeat() && left < SEAT_SEARCH_MS && !searching.has(flight) ? 0 : left);

/**
 * The verdict on a typed answer the stored list does not know; null when nobody could settle it in time. The question
 * must be in the library for a verdict to be stored (a day's question always is).
 */
export async function judge(prompt: SkyShotPrompt, matcher: Matcher, typed: string, opts: JudgeOptions, deps: JudgeDeps): Promise<Verdict | null> {
  const started = Date.now();
  const key = answerKey(typed);
  if (!key) return { fits: false };
  // A stored verdict answers everyone, whatever their wait, their allowance or anything else in flight.
  const known = await deps.store.get(prompt.id, key);
  const sure = knownVerdict(prompt, matcher, typed, known);
  if (sure?.fits) return sure;
  const left = () => opts.waitMs - (Date.now() - started);
  const deadline = started + opts.waitMs;
  const flight = `${prompt.id}|${key}`;
  // The model's doubt, stored when another pool had no search left, may still be searched (by this player's pool).
  if (known && !isDoubt(prompt, known)) return storedVerdict(prompt, matcher, known);
  const fact = known ? null : await careerFact(prompt, matcher, typed, left());
  if (fact) return fact;
  if (known) {
    // This player was counted when the doubt was read.
    const fallback = storedVerdict(prompt, matcher, known);
    const tryOwn = left() >= MIN_ASK_MS && deps.enabled();
    if (!tryOwn && !searching.has(flight)) return fallback;
    const reading: Reading = { verdict: 'unsure', name: known.name ?? '', rarity: 2, source: null };
    const wait = searchWait(flight, left());
    let allowance: Promise<unknown> = Promise.resolve();
    const found = shareSearch(flight, tryOwn ? () => { const took = deps.take('search', opts.pool); allowance = took; return took; } : null, deadline, opts.admitted,
      () => searchAndSave(prompt, matcher, typed, reading, deps, true, (said, searched) => saveReading(prompt, matcher, typed, key, said, searched, true, deps)));
    // Whether this kick used a check is known before the player goes on without the search.
    if (!wait) await within(allowance.catch(() => undefined), left());
    return within(found.then((r) => (r.ran ? r.verdict : fallback)), wait);
  }
  // Players of one pool typing the same new answer at the same moment share one question to the model (in this
  // process); another pool's allowance never decides for them. Each of them is counted once the verdict is stored.
  const pooled = `${flight}|${opts.pool}`;
  const share = async (running: Promise<Verdict | null>, last: boolean): Promise<{ verdict: Verdict | null } | null> => {
    const verdict = await within(running, left());
    // It ended without one while a search still runs: this player may have longer to wait for that.
    if (!verdict && !last && searching.has(flight)) return null;
    void running.then(() => deps.store.touch(prompt.id, key)).catch(() => undefined);
    return { verdict };
  };
  const running = inFlight.get(pooled);
  const shared = running && await share(running, false);
  if (shared) return shared.verdict;
  // Someone's search for this answer is running: its verdict, if it was admitted (else this player asks as usual), or
  // the one another pool's question to the model brings first.
  const other = searching.get(flight);
  if (other) {
    const works = POOLS.map((pool) => inFlight.get(`${flight}|${pool}`)).filter((work) => work !== undefined);
    const result = await within(Promise.race([other.catch(() => NOT_RUN), ...works.map((work) => work.then((verdict): Searched | Promise<never> => (verdict ? { ran: true, verdict } : never()), never))]), left());
    if (result?.verdict) {
      void deps.store.touch(prompt.id, key).catch(() => undefined);
      return result.verdict;
    }
    // It brought nothing: what the model still being asked for another pool knows, stored by then, answers and counts them.
    if (!result || result.ran) {
      await within(Promise.allSettled(works), left());
      const now = await deps.store.get(prompt.id, key);
      // Nothing yet: this player is counted once it is stored.
      if (!now) void Promise.allSettled([other, ...works]).then(() => deps.store.touch(prompt.id, key)).catch(() => undefined);
      return now && storedVerdict(prompt, matcher, now);
    }
    // Turned away: several players waited for it, and one of them may be asking already.
    const later = inFlight.get(pooled);
    if (later) return (await share(later, true))!.verdict;
  }
  const work = ask(prompt, matcher, typed, key, flight, left, deadline, opts, deps).finally(() => inFlight.delete(pooled));
  inFlight.set(pooled, work);
  return work;
}

async function ask(prompt: SkyShotPrompt, matcher: Matcher, typed: string, key: string, flight: string, left: () => number, deadline: number, opts: JudgeOptions, deps: JudgeDeps): Promise<Verdict | null> {
  const pool = opts.pool;
  if (left() < MIN_ASK_MS || !deps.enabled() || !(await deps.take('recall', pool))) return null;
  // An allowance that answered after this player stopped waiting is not used: the kick has already given its check back.
  if (Date.now() >= deadline) return null;
  opts.admitted?.();

  // Whichever of this player's two answers is stored first counts them.
  let counted = false;
  const count = () => { const was = counted; counted = true; return was; };
  const said = await fromMemory(prompt, matcher, typed, key, Math.max(1_000, left()), deps, count);
  if (!said) return null;
  if ('verdict' in said) return said.verdict;
  const save = (reading: Reading, searched: boolean) => saveReading(prompt, matcher, typed, key, reading, searched, count(), deps);
  // One search for this answer at a time (another player's, if one runs). None admitted in time: the model's doubt is
  // stored, so the learner looks it up later. A search that outlasts the wait stores what it finds.
  const wait = searchWait(flight, left());
  const settled = shareSearch(flight, () => deps.take('search', pool), deadline, undefined, () => searchAndSave(prompt, matcher, typed, said.doubt, deps, false, save))
    .then((r): Promise<Verdict | null> | Verdict | null => {
      if (!r.ran) return save(said.doubt, false);
      if (r.joined && !count()) void deps.store.touch(prompt.id, key).catch(() => undefined);
      return r.verdict;
    });
  return within(settled, wait);
}

/**
 * What the model knows, read against the list and stored when it settles the answer; `doubt` when a search has to
 * (nothing is stored then). Null: the model said nothing. `counted` tells whether this player was counted already.
 */
async function fromMemory(prompt: SkyShotPrompt, matcher: Matcher, typed: string, key: string, timeoutMs: number, deps: JudgeDeps, counted: () => boolean): Promise<{ verdict: Verdict | null } | { doubt: Reading } | null> {
  const recalled = await deps.recall(questionOf(prompt), typed, timeoutMs);
  if (!recalled) return null;
  const save = async (reading: Reading, searched: boolean, listed: number | null = null) => ({ verdict: await saveReading(prompt, matcher, typed, key, reading, searched, counted(), deps, listed) });
  const said = plausible(prompt, matcher, typed, recalled);
  const near = said.name.trim() || said.verdict === 'yes' || (said.verdict === 'unsure' && prompt.open) ? null : listedTypo(prompt, matcher, typed);
  // Refused for now and not stored: once the names are loaded the same text is read again.
  if (near === 'names loading') return { verdict: { fits: false } };
  if (near !== null) return save({ ...said, verdict: 'yes', name: prompt.answers[near].name.en ?? '' }, false, near);
  // The list was checked, the model was not: an answer it read as a listed one is right whatever it thinks of it, when
  // the text can be that answer at all.
  if (said.name && matcher.identify(said.name) !== null && resembles(prompt, matcher, typed, said.name)) return save({ ...said, verdict: 'yes' }, false);
  const stands = said.name ? await deps.store.named(prompt.id, said.name) : null;
  if (stands) return save({ ...said, verdict: stands.fits ? 'yes' : 'no', rarity: stands.tier ?? said.rarity }, stands.searched === true);
  return said.verdict !== 'unsure' || !prompt.open ? save(said, false) : { doubt: said };
}

/** Shorter than this, one letter off is as often another word or surname ("Castro", "Castor") as a slip. */
const TYPO_MIN_LETTERS = 7;
/** Footballers' names are only known well enough in these scripts to tell a typo from somebody else's name. */
const NAMES_UNKNOWN = /[^\P{L}\p{Script=Latin}\p{Script=Georgian}\p{Script=Greek}]/u;
/**
 * The one listed answer this text misspells, when the model refused it and named nobody. Never another footballer's name
 * or surname; `names loading` while that cannot be told yet.
 */
function listedTypo(prompt: SkyShotPrompt, matcher: Matcher, typed: string): number | 'names loading' | null {
  if (answerKey(typed).length < TYPO_MIN_LETTERS) return null;
  const near = matcher.find(typed);
  const people = isPeople(prompt.kind);
  if (near === null || !misspells(typed, prompt.answers[near], people)) return null;
  if (!people) return near;
  if (NAMES_UNKNOWN.test(typed)) return null;
  const names = currentFootballerNames();
  if (!names || namesPending(names, typed)) return 'names loading';
  if (/\p{Script=Greek}/u.test(typed) && !names.greek) return null;
  const forms = [...Object.values(prompt.answers[near].name), ...(prompt.answers[near].alt ?? [])].filter((form): form is string => !!form);
  if (namesSomeoneElseThan(names, typed, () => forms, { person: true, respace: true })) return null;
  // "Teo Dimitram" is a misspelt Teo Dimitran also when an Ivo Dimitram plays; "Dimitram" alone is not.
  const whole = misspells(typed, { name: prompt.answers[near].name }, false) && normalizeAnswer(typed).includes(' ');
  const surnamed = whole ? [] : names.surnamed?.(typed) ?? [];
  if (surnamed.length === 0) return near;
  const meant = identityOf(names, typed, forms);
  return surnamed.some((pid) => meant.has(pid)) ? near : null;
}

/**
 * One web search per answer at a time (in this process). Whoever types it meanwhile waits for that one; when it was
 * turned away (its pool had none left) they try their own allowance (`admit`; null: only wait). `admit` must answer
 * before `deadline`: one that answers later searches nothing, so no check is spent for a player who stopped waiting.
 */
async function shareSearch(flight: string, admit: (() => Promise<boolean>) | null, deadline: number, admitted: (() => void) | undefined, start: () => Promise<Verdict | null>): Promise<Searched> {
  for (let other = searching.get(flight); other; other = searching.get(flight)) {
    const result = await other;
    if (result.ran) return { ...result, joined: true };
    if (searching.get(flight) === other) searching.delete(flight);
  }
  if (!admit || Date.now() >= deadline) return NOT_RUN;
  // Set before the first await: whoever comes next waits for this one.
  const work = (async (): Promise<Searched> => {
    if (!(await admit()) || Date.now() >= deadline) return NOT_RUN;
    admitted?.();
    return { ran: true, verdict: await start() };
  })();
  searching.set(flight, work);
  void work.catch(() => undefined).finally(() => { if (searching.get(flight) === work) searching.delete(flight); });
  return work;
}

/** Kinds whose answers are names, written much the same in every language; a term or a country is translated. */
const NAMES = new Set(['footballer', 'person', 'club', 'brand']);
/** The name a model read into a text could be what was typed: it looks like one of the answer's known spellings. */
function resembles(prompt: SkyShotPrompt, matcher: Matcher, typed: string, name: string): boolean {
  const index = matcher.identify(name);
  const answer = index === null ? null : prompt.answers[index];
  return looksLike(typed, [name, ...(answer ? [...Object.values(answer.name).filter((text): text is string => !!text), ...(answer.alt ?? [])] : [])]);
}
/** A man, a club or a brand that nothing in the text looks like is the model's guess, not what the player meant. */
const plausible = (prompt: SkyShotPrompt, matcher: Matcher, typed: string, said: Reading): Reading =>
  (!said.name || !NAMES.has(prompt.kind) || resembles(prompt, matcher, typed, said.name) ? said : { ...said, name: '', verdict: said.verdict === 'yes' ? 'unsure' : said.verdict });

const questionOf = (prompt: SkyShotPrompt): OpenQuestion => ({ question: prompt.question.en, rule: prompt.rule, kind: prompt.kind });

async function saveReading(prompt: SkyShotPrompt, matcher: Matcher, typed: string, key: string, said: Reading, searched: boolean, counted: boolean, deps: JudgeDeps, listed: number | null = null): Promise<Verdict | null> {
  const fits = said.verdict === 'yes';
  const index = listed ?? (fits ? matcher.identify(said.name) : null);
  return storedVerdict(prompt, matcher, await deps.store.put(prompt.id, key, {
    fits, name: said.name || null, tier: fits ? said.rarity : null, answerId: index !== null ? prompt.answers[index].id : null,
    typed: typed.trim().slice(0, 60), refused: fits && index === null && !prompt.open, unsure: said.verdict === 'unsure', searched, source: said.source, model: config.ANSWER_CHECK_MODEL, counted,
  }));
}

/**
 * One web search for this answer at a time (shared by everyone who types it); `doubt` is stored when none comes back.
 * `last`: a second try at a stored doubt; a search that fails again marks it searched, so it is not tried all day.
 */
function searchAndSave(prompt: SkyShotPrompt, matcher: Matcher, typed: string, doubt: Reading, deps: JudgeDeps, last: boolean, save: (said: Reading, searched: boolean) => Promise<Verdict | null>): Promise<Verdict | null> {
  return deps.search(questionOf(prompt), typed, SEARCH_MS)
    .catch((error: unknown) => { logger.warn({ err: error }, 'Sky Shot search failed'); return null; })
    .then((found) => {
      const said = found ? plausible(prompt, matcher, typed, found) : doubt;
      return save(said, found !== null || last);
    })
    .catch((error: unknown) => { logger.warn({ err: error }, 'Sky Shot search verdict was not stored'); return null; });
}

/** The result of `work` if it comes within `ms`; null otherwise (the work goes on). */
async function within<T>(work: Promise<T>, ms: number): Promise<T | null> {
  if (ms < MIN_WAIT_MS) {
    void work.catch(() => undefined);
    return null;
  }
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
