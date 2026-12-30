import type { Request, Response } from 'express';
import type { Sql } from 'postgres';
import { setImmediate as yieldToGames } from 'node:timers/promises';
import { z } from 'zod';
import { config } from '../../core/config.js';
import { ConflictError } from '../../core/errors.js';
import { loadIndex } from '../../core/index-build.js';
import { checksEnabled } from '../open-answers/open-answers.check.js';
import { sql } from '../../db/index.js';
import { KICKS_PER_DAY } from './sky-shot.rules.js';
import { playableSteps, type LibraryQuestion } from './sky-shot.seed.js';

// The Sky Shot builder is a worker on the HQ server: it makes new questions (Opus writes, two separate Opus reads review)
// and loads the approved ones into the library. HQ sees what it is doing and can ask it for more.

type Db = Sql;

/** A builder that has not written for this long is shown as stopped. */
const SILENT_MS = 30 * 60_000;

export interface BuilderView {
  /** Ready questions no day holds yet, and the days they make. */
  unused: number;
  daysInLibrary: number;
  /** Questions loaded but not ready (a person or a reviewer still has to pass them). */
  drafts: number;
  status: { seenAt: string; running: boolean; doing: string; detail: Record<string, unknown> } | null;
  request: { id: number; questions: number; state: string; askedAt: string; finishedAt: string | null; made: number; note: string } | null;
  liveCheck: LiveCheck;
}

/**
 * The live check of answers no list knows (the model, then a web search when it is unsure): how often it ran, against the
 * daily limits, what it decided, and about what it cost. Days are UTC, as the limits are.
 */
export interface LiveCheck {
  model: string;
  on: boolean;
  limits: { recall: number; search: number };
  today: { recall: number; search: number };
  week: { recall: number; search: number };
  /** Verdicts the model gave in the last 7 days. */
  verdicts: { right: number; wrong: number; unsure: number; searched: number };
  /** Dollars, from measured prices per check; a guide, not the bill. */
  costToday: number;
  costWeek: number;
}

/** Measured 2026-12-20 on our prompts: dollars per model check; a search adds its fee and the pages it reads. */
const PER_RECALL: Record<string, number> = { 'claude-sonnet-5-6': 0.003, 'claude-sonnet-5-5': 0.003, 'claude-haiku-5-5': 0.0002, 'claude-opus-5-6': 0.006, 'claude-opus-5-5': 0.006 };
const PER_SEARCH = 0.015;
const costOf = (model: string, used: { recall: number; search: number }) =>
  Math.round(((PER_RECALL[model] ?? 0.003) * used.recall + PER_SEARCH * used.search) * 100) / 100;

async function liveCheckOf(db: Db): Promise<LiveCheck> {
  const model = config.ANSWER_CHECK_MODEL;
  const rows = await db<Array<{ step: 'recall' | 'search'; today: number; week: number }>>`
    SELECT step, coalesce(sum(used) FILTER (WHERE day = (now() AT TIME ZONE 'UTC')::date), 0)::int AS today, coalesce(sum(used), 0)::int AS week
    FROM open_answer_checks WHERE game LIKE 'sky\_shot%' AND day > (now() AT TIME ZONE 'UTC')::date - 7 GROUP BY step`;
  const used = (period: 'today' | 'week') => ({ recall: rows.find((r) => r.step === 'recall')?.[period] ?? 0, search: rows.find((r) => r.step === 'search')?.[period] ?? 0 });
  const [verdicts] = await db<Array<LiveCheck['verdicts']>>`
    SELECT count(*) FILTER (WHERE fits AND NOT unsure)::int AS right, count(*) FILTER (WHERE NOT fits AND NOT unsure)::int AS wrong,
      count(*) FILTER (WHERE unsure)::int AS unsure, count(*) FILTER (WHERE searched)::int AS searched
    FROM sky_shot_judgements WHERE model IS NOT NULL AND created_at > now() - interval '7 days'`;
  const today = used('today'); const week = used('week');
  return {
    model, on: checksEnabled(), limits: { recall: config.ANSWER_CHECK_DAILY_RECALLS, search: config.ANSWER_CHECK_DAILY_SEARCHES },
    today, week, verdicts: verdicts ?? { right: 0, wrong: 0, unsure: 0, searched: 0 }, costToday: costOf(model, today), costWeek: costOf(model, week),
  };
}

const present = async (db: Db, table: string) => (await db<Array<{ ok: boolean }>>`SELECT to_regclass(${`public.${table}`}) IS NOT NULL AS ok`)[0]?.ok === true;

/** What the builder last said about itself; null when it never did. `running`: it was heard from lately. */
export async function builderStatus(db: Db = sql, now: Date = new Date()): Promise<BuilderView['status']> {
  if (!(await present(db, 'sky_shot_builder_status'))) return null;
  const [status] = await db<Array<{ seen_at: Date; doing: string; detail: Record<string, unknown> }>>`SELECT seen_at, doing, detail FROM sky_shot_builder_status WHERE id = 1`;
  return status ? { seenAt: status.seen_at.toISOString(), running: now.getTime() - status.seen_at.getTime() < SILENT_MS, doing: status.doing, detail: status.detail } : null;
}

/** Whether a question may be played, by its id and content: checking one takes milliseconds, and there are hundreds. */
let playable = new Map<string, boolean>();
const CHECK_AT_ONCE = 5;

/** How many ready questions no day holds yet. Only new or changed ones are read and checked, a few at a time: all of them in one go held every game on the server up for seconds. */
async function countUnused(db: Db): Promise<number> {
  const rows = await db<Array<{ id: string; hash: string }>>`
    SELECT q.id, md5(q.content::text) AS hash FROM sky_shot_questions q WHERE q.status = 'ready'
      AND NOT EXISTS (SELECT 1 FROM sky_shot_days d WHERE d.prompts->'prompts' @> jsonb_build_array(jsonb_build_object('id', q.id)))`;
  const known = playable;
  const next = new Map<string, boolean>();
  const unread: string[] = [];
  for (const { id, hash } of rows) {
    const verdict = known.get(`${id}:${hash}`);
    if (verdict === undefined) unread.push(id); else next.set(`${id}:${hash}`, verdict);
  }
  for (let at = 0; at < unread.length; at += CHECK_AT_ONCE) {
    const questions = await db<Array<LibraryQuestion & { hash: string }>>`
      SELECT id, content, md5(content::text) AS hash FROM sky_shot_questions WHERE id = ANY(${unread.slice(at, at + CHECK_AT_ONCE)}) AND status = 'ready'`;
    for (const question of questions) {
      await yieldToGames();
      next.set(`${question.id}:${question.hash}`, await loadIndex(playableSteps(question)));
    }
  }
  playable = next;
  return [...next.values()].filter(Boolean).length;
}

const counting = new WeakMap<Db, { since: number; count: Promise<number> }>();
/** A count that takes longer hangs on a query that stopped answering: the next page starts its own. */
const SHARED_MS = 30_000;
/** Several HQ pages ask at once, and the first count after a start takes a while: they share it. */
export function unusedPlayable(db: Db): Promise<number> {
  const held = counting.get(db);
  if (held && Date.now() - held.since < SHARED_MS) return held.count;
  const mine = { since: Date.now(), count: countUnused(db).finally(() => { if (counting.get(db) === mine) counting.delete(db); }) };
  counting.set(db, mine);
  return mine.count;
}

export async function builderView(db: Db = sql, now: Date = new Date()): Promise<BuilderView> {
  const unused = await unusedPlayable(db);
  const [{ drafts }] = await db<Array<{ drafts: number }>>`SELECT count(*)::int AS drafts FROM sky_shot_questions WHERE status = 'draft'`;
  const view: BuilderView = { unused, daysInLibrary: Math.floor(unused / KICKS_PER_DAY), drafts, status: null, request: null, liveCheck: await liveCheckOf(db) };
  if (!(await present(db, 'sky_shot_build_requests'))) return view;
  view.status = await builderStatus(db, now);
  const [request] = await db<Array<{ id: string; questions: number; state: string; asked_at: Date; finished_at: Date | null; made: number; note: string }>>`
    SELECT id, questions, state, asked_at, finished_at, made, note FROM sky_shot_build_requests ORDER BY asked_at DESC LIMIT 1`;
  if (request) view.request = { id: Number(request.id), questions: request.questions, state: request.state, askedAt: request.asked_at.toISOString(), finishedAt: request.finished_at?.toISOString() ?? null, made: request.made, note: request.note };
  return view;
}

/** Asks the builder for `questions` more; one request waits or runs at a time. */
export async function askBuilder(questions: number, userId: string | null, db: Db = sql): Promise<BuilderView['request']> {
  const [row] = await db<Array<{ id: string }>>`
    INSERT INTO sky_shot_build_requests (questions, asked_by) VALUES (${questions}, ${userId})
    ON CONFLICT ((true)) WHERE state IN ('waiting', 'working') DO NOTHING RETURNING id`;
  if (!row) throw new ConflictError('The builder already has a request: it shows here when it is done');
  return (await builderView(db)).request;
}

export const askBuilderBodySchema = z.object({ questions: z.number().int().min(1).max(49) }).strict();

const userId = (req: Request) => req.user?.id ?? null;
export const skyShotBuilderController = {
  async view(_req: Request, res: Response): Promise<void> {
    res.json(await builderView());
  },
  async ask(req: Request, res: Response): Promise<void> {
    res.status(201).json(await askBuilder((req.validated.body as z.infer<typeof askBuilderBodySchema>).questions, userId(req)));
  },
};
