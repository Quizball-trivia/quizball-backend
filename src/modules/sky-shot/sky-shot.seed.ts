import { createHash } from 'node:crypto';
import type { Sql } from 'postgres';
import { addDays, releaseDay } from '../daily/daily.calendar.js';
import { canonical } from '../pistas/pistas.seed.js';
import { CONTENT_START, RANKED_START, skyShotCalendar } from './sky-shot.days.js';
import { problemsOf, type QuestionContent } from './sky-shot.library.js';
import { everApproved, originOf } from './sky-shot.origin.js';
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
export function isPlayable(question: LibraryQuestion): boolean {
  return promptOf(question) !== null && problemsOf(question.id, question.content as QuestionContent).length === 0;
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

export interface BuildOutcome { ready: number; from: string | null; through: string | null; built: number; stored: number }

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

/**
 * Appends up to `count` days after the last stored one, starting today at the earliest (days that went by without
 * content stay empty), in ONE transaction under the Sky Shot content lock. Stored days are never touched here.
 */
export async function buildDays(sql: Sql, opts: { count: number; dryRun: boolean; now: Date; from?: string }): Promise<BuildOutcome> {
  return sql.begin(async (transaction) => {
    const tx = transaction as unknown as Sql;
    await lockContent(tx);
    const stored = await tx<Array<{ day: string; ids: string[] }>>`
      SELECT day::text AS day, ARRAY(SELECT p->>'id' FROM jsonb_array_elements(prompts->'prompts') AS p) AS ids FROM sky_shot_days ORDER BY day`;
    const used = new Set(stored.flatMap((row) => row.ids));
    // The owner's own questions first, then in the order they entered the library.
    const rows = await tx<Array<LibraryQuestion & { source: string; origin: unknown }>>`
      SELECT id, content, source, origin FROM sky_shot_questions WHERE status = 'ready' ORDER BY (source = 'owner') DESC, seq`;
    const ready = rows.filter((row) => !used.has(row.id) && isPlayable(row) && reviewedEnough(row)).map(promptOf).filter((prompt): prompt is SkyShotPrompt => prompt !== null);
    const outcome: BuildOutcome = { ready: ready.length, from: null, through: null, built: 0, stored: stored.length };
    const first = nextBuildDay(stored.at(-1)?.day ?? null, releaseDay(opts.now), opts.from);
    for (const [i, prompts] of planDays(ready, opts.count).entries()) {
      const day = addDays(first, i);
      const number = skyShotCalendar.dayNumber(day);
      const pack = packOf(prompts);
      if (!opts.dryRun) {
        await tx`INSERT INTO sky_shot_days (day, number, content_version, prompts) VALUES (${day}, ${number}, ${contentHash(pack)}, ${tx.json(pack as never)})`;
      }
      outcome.from ??= day;
      outcome.through = day;
      outcome.built += 1;
    }
    return outcome;
  }) as Promise<BuildOutcome>;
}
