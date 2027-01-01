import { createHash } from 'node:crypto';
import type { Sql } from 'postgres';
import { addDays, releaseDay } from '../daily/daily.calendar.js';
import { canonical } from '../pistas/pistas.seed.js';
import { CONTENT_START, RANKED_START, skyShotCalendar } from './sky-shot.days.js';
import { setImmediate as yieldToGames } from 'node:timers/promises';
import { finishIndex, loadIndex } from '../../core/index-build.js';
import { passedAs } from '../questions/broken-words.kept.js';
import { problemSteps, type QuestionContent } from './sky-shot.library.js';
import { everApproved, originOf } from './sky-shot.origin.js';
import { askedBefore, printFor, repeatsAmong } from './sky-shot.repeats.js';
import { KICKS_PER_DAY, skyShotPackSchema, skyShotPromptSchema, type SkyShotPack, type SkyShotPrompt } from './sky-shot.rules.js';

/**
 * Builds and stores Sky Shot days from the question library (sky_shot_questions). A day is seven ready questions no
 * day has used, complete in every language; a question is used once. Nothing here may print a question or an answer:
 * messages name days and counts only.
 */
export const SKY_SHOT_CONTENT_LOCK = 'sky-shot-content';

const hashOf = (text: string): string => createHash('sha256').update(text).digest('hex');
/** A day's content version: sha256 over the canonical JSON of the stored content, first 8 hex digits. */
export const contentHash = (content: unknown): number => parseInt(hashOf(canonical(content)).slice(0, 8), 16) || 1;

export interface LibraryQuestion { id: string; content: unknown }

/** A library question as a day stores it; null when its content is not a complete question. */
export function promptOf(question: LibraryQuestion): SkyShotPrompt | null {
  const parsed = skyShotPromptSchema.safeParse({ ...(question.content as object), id: question.id });
  return parsed.success ? parsed.data : null;
}

/** Pure: a question HQ would let be Ready as it stands (one check for days, swaps, imports and HQ). Only these go into a day. */
export const isPlayable = (question: LibraryQuestion): boolean => finishIndex(playableSteps(question));

/** isPlayable in steps, for a server that has games running. A question not in the shape promptOf expects has a problem too. */
export function* playableSteps(question: LibraryQuestion): Generator<void, boolean> {
  return (yield* problemSteps(question.id, question.content as QuestionContent)).length === 0;
}

/** Whether a question may be played, by its id, its content and the words a person passed: checking one takes milliseconds, and there are hundreds. */
let verdicts = new Map<string, boolean>();
const CHECK_AT_ONCE = 5;
type Hashed = LibraryQuestion & { hash: string };
const keyOf = ({ id, hash }: Pick<Hashed, 'id' | 'hash'>): string => `${id}:${hash}:${passedAs()}`;

/** isPlayable for a server that has games running: a question it has read already costs nothing, a new one is read in slices. */
async function playableNow(question: Hashed): Promise<boolean> {
  const key = keyOf(question);
  const known = verdicts.get(key);
  if (known !== undefined) return known;
  await yieldToGames();
  const verdict = await loadIndex(playableSteps(question));
  verdicts.set(key, verdict);
  return verdict;
}

/** How many ready questions no day holds yet. Only new or changed ones are read and checked, a few at a time: all of them in one go held every game on the server up for seconds. */
export async function countUnused(db: Sql): Promise<number> {
  const rows = await db<Array<{ id: string; hash: string }>>`
    SELECT q.id, md5(q.content::text) AS hash FROM sky_shot_questions q WHERE q.status = 'ready'
      AND NOT EXISTS (SELECT 1 FROM (SELECT p->>'id' AS id FROM sky_shot_days d CROSS JOIN LATERAL jsonb_array_elements(d.prompts->'prompts') p) used WHERE used.id = q.id)`;
  const unread = rows.filter((row) => !verdicts.has(keyOf(row))).map((row) => row.id);
  const read: Array<Pick<Hashed, 'id' | 'hash'>> = [];
  for (let at = 0; at < unread.length; at += CHECK_AT_ONCE) {
    const questions = await db<Hashed[]>`
      SELECT id, content, md5(content::text) AS hash FROM sky_shot_questions WHERE id = ANY(${unread.slice(at, at + CHECK_AT_ONCE)}) AND status = 'ready'`;
    for (const question of questions) await playableNow(question);
    read.push(...questions.map(({ id, hash }) => ({ id, hash })));
  }
  // What no row names any more is forgotten.
  const keys = new Set([...rows, ...read].map(keyOf));
  verdicts = new Map([...verdicts].filter(([key]) => keys.has(key)));
  return [...keys].filter((key) => verdicts.get(key)).length;
}

/** A question the builder made goes into a day only once both reviewers approved it. */
export const reviewedEnough = (row: { source: string; origin: unknown }): boolean => row.source !== 'agent' || everApproved(originOf(row.origin));

/** Pure: the next days' questions, seven each, in library order; a remainder under seven waits for more questions. */
export function planDays(ready: readonly SkyShotPrompt[], count: number): SkyShotPrompt[][] {
  const days: SkyShotPrompt[][] = [];
  for (let i = 0; i + KICKS_PER_DAY <= ready.length && days.length < count; i += KICKS_PER_DAY) days.push(ready.slice(i, i + KICKS_PER_DAY));
  return days;
}

export function packOf(prompts: readonly SkyShotPrompt[]): SkyShotPack {
  const parsed = skyShotPackSchema.safeParse({ prompts });
  // The issue path names the field; its message could quote content, so only the path is given.
  if (!parsed.success) throw new Error(`invalid content (${parsed.error.issues.slice(0, 4).map((issue) => issue.path.join('.') || 'shape').join(', ')})`);
  return parsed.data;
}

export async function lockContent(tx: Sql): Promise<void> {
  await tx`SET LOCAL lock_timeout = '5s'`;
  await tx`SET LOCAL statement_timeout = '120s'`;
  await tx`SELECT pg_advisory_xact_lock(hashtext(${SKY_SHOT_CONTENT_LOCK}))`;
}

/** `left`: ready questions no day has used after this. `missing`: days that were asked for and are not there, for want of questions. */
export interface BuildOutcome { ready: number; from: string | null; through: string | null; built: number; stored: number; left: number; missing: number; /** Ready questions that ask what a day or a show asks already, by id. */ repeats: string[] }

/**
 * Pure: the first day to build: the day after the last stored one, but never a day that is already over. `from` names a
 * later one (a launch day), leaving the days before it empty on purpose.
 */
export function nextBuildDay(lastStored: string | null, today: string, from?: string): string {
  // Never before the launch: a day built earlier would use up questions nobody plays for rank.
  const next = [lastStored ? addDays(lastStored, 1) : CONTENT_START, today, RANKED_START].reduce((a, b) => (a > b ? a : b));
  if (from && from < next) throw new Error(`The first day that can be built is ${next}`);
  return from ?? next;
}

/** The days from today (never before the launch) that keep `ahead` days stored. */
const aheadDays = (today: string, ahead: number): string[] => {
  const first = [today, CONTENT_START, RANKED_START].reduce((a, b) => (a > b ? a : b));
  return Array.from({ length: ahead }, (_, i) => addDays(first, i));
};

async function storedAmong(sql: Sql, days: readonly string[]): Promise<Set<string>> {
  const rows = await sql<Array<{ day: string }>>`SELECT day::text AS day FROM sky_shot_days WHERE day = ANY(${days as string[]}::date[])`;
  return new Set(rows.map((row) => row.day));
}

/**
 * Appends up to `count` days after the last stored one, starting today at the earliest (days that went by without
 * content stay empty), in ONE transaction under the Sky Shot content lock. Stored days are never touched here.
 * `ahead`: instead, fills every missing day of the next `ahead` from today (decided under the lock, so two servers
 * never both add one); when none is missing it reads nothing else and takes no lock.
 */
export async function buildDays(sql: Sql, opts: { count: number; dryRun: boolean; now: Date; from?: string; ahead?: number }): Promise<BuildOutcome> {
  const today = releaseDay(opts.now);
  const wanted = opts.ahead === undefined ? null : aheadDays(today, opts.ahead);
  if (wanted && (await storedAmong(sql, wanted)).size === wanted.length) return { ready: 0, from: null, through: null, built: 0, stored: -1, left: 0, missing: 0, repeats: [] };
  // Read before the lock is taken, so that nobody waits for it; under the lock only what changed since is read.
  if (await countUnused(sql)) await askedBefore(sql);
  return sql.begin(async (transaction) => {
    const tx = transaction as unknown as Sql;
    await lockContent(tx);
    const [{ stored, last }] = await tx<Array<{ stored: number; last: string | null }>>`SELECT count(*)::int AS stored, max(day)::text AS last FROM sky_shot_days`;
    let days: string[];
    if (wanted) {
      const have = await storedAmong(tx, wanted);
      days = wanted.filter((day) => !have.has(day));
    } else {
      const first = nextBuildDay(last, today, opts.from);
      days = Array.from({ length: opts.count }, (_, i) => addDays(first, i));
    }
    const outcome: BuildOutcome = { ready: 0, from: null, through: null, built: 0, stored, left: 0, missing: 0, repeats: [] };
    // Another server stored the missing day first.
    if (days.length === 0) return wanted ? { ...outcome, stored: -1 } : outcome;
    // Unused ready questions only (used ones are matched in the database), the owner's first, then in library order.
    // The review log is read whole, as before, but only for builder questions: it decides whether one may be dealt.
    const rows = await tx<Array<Hashed & { source: string; origin: unknown }>>`
      SELECT q.id, q.content, md5(q.content::text) AS hash, q.source, CASE WHEN q.source = 'agent' THEN q.origin END AS origin
      FROM sky_shot_questions q
      WHERE q.status = 'ready' AND NOT EXISTS (
        SELECT 1 FROM sky_shot_days d, jsonb_array_elements(d.prompts->'prompts') AS p WHERE p->>'id' = q.id)
      ORDER BY (q.source = 'owner') DESC, q.seq`;
    const playable: SkyShotPrompt[] = [];
    for (const row of rows) {
      await yieldToGames();
      const prompt = reviewedEnough(row) && (await playableNow(row)) ? promptOf(row) : null;
      if (prompt) playable.push(prompt);
    }
    // Used once by its id is not enough: another one may ask the same, in a day or in a show.
    const hashes = new Map(rows.map((row) => [row.id, row.hash]));
    const candidates = [];
    for (const prompt of playable) candidates.push(await printFor(`${prompt.id}:${hashes.get(prompt.id)}`, prompt.id, () => prompt));
    const repeats = playable.length ? await repeatsAmong(candidates, await askedBefore(tx)) : new Map();
    const ready = playable.filter((prompt) => !repeats.has(prompt.id));
    outcome.repeats = [...repeats.keys()];
    outcome.ready = ready.length;
    for (const [i, prompts] of planDays(ready, days.length).entries()) {
      const day = days[i];
      const number = skyShotCalendar.dayNumber(day);
      const pack = packOf(prompts);
      if (!opts.dryRun) {
        await tx`INSERT INTO sky_shot_days (day, number, content_version, prompts) VALUES (${day}, ${number}, ${contentHash(pack)}, ${tx.json(pack as never)})`;
      }
      outcome.from ??= day;
      outcome.through = day;
      outcome.built += 1;
    }
    outcome.left = ready.length - outcome.built * KICKS_PER_DAY;
    outcome.missing = days.length - outcome.built;
    return outcome;
  }) as Promise<BuildOutcome>;
}
