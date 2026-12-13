import type { Request, Response } from 'express';
import type { Sql } from 'postgres';
import { z } from 'zod';
import { ConflictError, NotFoundError, ValidationError } from '../../core/errors.js';
import { sql } from '../../db/index.js';
import { releaseDay } from '../daily/daily.calendar.js';
import { answerKey, buildMatcher } from './sky-shot.match.js';
import { ANSWER_KINDS, isPeople, KICKS_PER_DAY, skyShotAnswerSchema, skyShotPromptSchema, TIERS, type SkyShotAnswer, type SkyShotPrompt } from './sky-shot.rules.js';
import { buildDays, contentHash, lockContent, packOf, promptOf } from './sky-shot.seed.js';
import { skyShotContent } from './sky-shot.service.js';

/**
 * Sky Shot in HQ: the question library (write, change, check, drop), the days built from it, and what the judge said
 * of answers the stored lists did not know. A change to a question reaches every day after today that holds it; today
 * and the past keep what was played (a new spelling still reaches today's players through the stored verdicts).
 */
const idSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{1,78}[a-z0-9]$/, 'Lower-case letters, digits and hyphens');
// A question as HQ sends it: the stored question without its id.
export const questionContentSchema = z.object({
  kind: z.enum(ANSWER_KINDS),
  question: skyShotPromptSchema.innerType().shape.question,
  rule: z.string().trim().max(1_000).default(''),
  open: z.boolean(),
  answers: z.array(skyShotAnswerSchema).max(4_000),
}).strict();
export type QuestionContent = z.infer<typeof questionContentSchema>;
const STATUSES = ['draft', 'ready', 'dropped'] as const;
type Status = (typeof STATUSES)[number];

export const questionParamSchema = z.object({ id: idSchema });
export const listQuestionsQuerySchema = z.object({ status: z.enum(STATUSES).optional() });
export const createQuestionBodySchema = z.object({
  id: idSchema.optional(), content: questionContentSchema, status: z.enum(['draft', 'ready']).default('draft'),
  source: z.enum(['owner', 'agent', 'hq']).default('hq'), note: z.string().max(2_000).default(''),
}).strict();
export const updateQuestionBodySchema = z.object({
  version: z.number().int().min(1), content: questionContentSchema.optional(), status: z.enum(STATUSES).optional(), note: z.string().max(2_000).optional(),
}).strict();
export const buildDaysBodySchema = z.object({ days: z.number().int().min(1).max(60).default(7) }).strict();
export const dayParamSchema = z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });
export const swapBodySchema = z.object({ kick: z.number().int().min(0).max(KICKS_PER_DAY - 1), questionId: idSchema }).strict();
export const judgementsQuerySchema = z.object({ review: z.enum(['pending', 'all']).default('pending'), questionId: idSchema.optional() });
export const judgementParamSchema = z.object({ id: z.string().uuid() });
export const decideJudgementBodySchema = z.object({
  /** agree: the verdict stands; set: HQ gives the verdict; merge: the answer (or the spelling) goes into the question's list. */
  action: z.enum(['agree', 'set', 'merge']),
  fits: z.boolean().optional(),
  name: z.string().trim().min(1).max(120).optional(),
  tier: z.number().int().min(0).max(TIERS - 1).optional(),
}).strict();

type Db = Sql;
interface QuestionRow { id: string; status: Status; source: string; content: unknown; note: string; version: number; updated_at: Date }

/** Pure: why a question may not be played yet; empty when it may. */
export function problemsOf(id: string, content: QuestionContent): string[] {
  const problems: string[] = [];
  const parsed = skyShotPromptSchema.safeParse({ ...content, id });
  if (!parsed.success) problems.push(...parsed.error.issues.slice(0, 5).map((issue) => `${issue.path.join('.') || 'question'}: ${issue.message}`));
  // Two answers that read the same would make one of them unreachable.
  const seen = new Map<string, string>();
  for (const answer of content.answers) {
    for (const spelling of [...Object.values(answer.name), ...answer.alt]) {
      const key = answerKey(spelling ?? '');
      const other = seen.get(key);
      if (key && other && other !== answer.id) problems.push(`"${spelling}" is a spelling of two answers (${other} and ${answer.id})`);
      if (key) seen.set(key, answer.id);
    }
  }
  if (!content.answers.some((a) => a.tier === 0)) problems.push('No answer is marked as the obvious one (rarity 0)');
  return problems.slice(0, 12);
}

/** Pure: a URL-safe id from a question's English text. */
export const slugOf = (text: string): string => {
  const slug = text.toLowerCase().normalize('NFD').replace(/\p{M}+/gu, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/g, '');
  return slug.length >= 3 ? slug : `question-${slug}`.padEnd(12, '0');
};

/**
 * Pure: the question with a judged answer taken into its list. An answer the list already holds (found by `name`)
 * gains the typed text as a spelling; otherwise it is added as a new answer of the given rarity.
 */
export function mergeAnswer(id: string, content: QuestionContent, judged: { typed: string; name: string; tier: number }): QuestionContent {
  const prompt = { ...content, id } as SkyShotPrompt;
  const at = buildMatcher(prompt.answers, isPeople(prompt.kind)).find(judged.name);
  if (at !== null) {
    const answers = content.answers.map((answer, i) => (i === at && answerKey(judged.typed) && !answer.alt.some((s) => answerKey(s) === answerKey(judged.typed)) ? { ...answer, alt: [...answer.alt, judged.typed] } : answer));
    return { ...content, answers };
  }
  let answerId = slugOf(judged.name);
  for (let n = 2; content.answers.some((a) => a.id === answerId); n += 1) answerId = `${slugOf(judged.name)}-${n}`;
  const added: SkyShotAnswer = { id: answerId, name: { en: judged.name }, alt: answerKey(judged.typed) !== answerKey(judged.name) ? [judged.typed] : [], tier: judged.tier };
  return { ...content, answers: [...content.answers, added] };
}

const summary = (row: QuestionRow, usedOn: string | null, pending: number) => {
  const content = row.content as Partial<QuestionContent>;
  return {
    id: row.id, status: row.status, source: row.source, kind: content.kind ?? 'other', question: content.question ?? { en: '' }, open: content.open === true,
    answers: Array.isArray(content.answers) ? content.answers.length : 0, note: row.note, version: row.version, usedOn, pendingJudgements: pending, updatedAt: row.updated_at.toISOString(),
  };
};

/** Rewrites every day after today that holds the question with its new content (under the content lock). */
async function republish(tx: Db, id: string, content: QuestionContent, today: string): Promise<number> {
  const days = await tx<Array<{ day: string; prompts: { prompts: SkyShotPrompt[] } }>>`
    SELECT day::text AS day, prompts FROM sky_shot_days WHERE day > ${today} AND prompts->'prompts' @> ${tx.json([{ id }] as never)}`;
  for (const row of days) {
    const pack = packOf(row.prompts.prompts.map((prompt) => (prompt.id === id ? { ...content, id } as SkyShotPrompt : prompt)));
    await tx`UPDATE sky_shot_days SET prompts = ${tx.json(pack as never)}, content_version = ${contentHash(pack)} WHERE day = ${row.day}`;
  }
  return days.length;
}

export function createSkyShotHq(deps: { sql: Db; now: () => Date; contentStale: () => void }) {
  const db = deps.sql;

  async function saveQuestion(tx: Db, id: string, version: number, change: { content?: QuestionContent; status?: Status; note?: string }, userId: string | null) {
    const [row] = await tx<QuestionRow[]>`SELECT id, status, source, content, note, version, updated_at FROM sky_shot_questions WHERE id = ${id} FOR UPDATE`;
    if (!row) throw new NotFoundError('Question not found');
    if (row.version !== version) throw new ConflictError('Someone changed this question; reload it');
    const content = change.content ?? (row.content as QuestionContent);
    const status = change.status ?? row.status;
    if (status === 'ready') {
      const problems = problemsOf(id, content);
      if (problems.length) throw new ValidationError(`Not ready to be played: ${problems.join('; ')}`);
    }
    const [used] = await tx<Array<{ day: string }>>`SELECT day::text AS day FROM sky_shot_days WHERE prompts->'prompts' @> ${tx.json([{ id }] as never)} ORDER BY day LIMIT 1`;
    if (used && status !== 'ready') throw new ValidationError(`It is in the day of ${used.day}: swap it out of that day first`);
    const [saved] = await tx<QuestionRow[]>`
      UPDATE sky_shot_questions SET content = ${tx.json(content as never)}, status = ${status}, note = ${change.note ?? row.note}, version = version + 1, updated_by = ${userId}
      WHERE id = ${id} RETURNING id, status, source, content, note, version, updated_at`;
    const days = change.content ? await republish(tx, id, content, releaseDay(deps.now())) : 0;
    return { saved, days };
  }

  return {
    async questions(status?: Status) {
      const rows = await db<Array<QuestionRow & { used_on: string | null; pending: number }>>`
        SELECT q.id, q.status, q.source, q.content, q.note, q.version, q.updated_at,
          (SELECT min(d.day)::text FROM sky_shot_days d WHERE d.prompts->'prompts' @> jsonb_build_array(jsonb_build_object('id', q.id))) AS used_on,
          (SELECT count(*)::int FROM sky_shot_judgements j WHERE j.question_id = q.id AND j.review = 'pending') AS pending
        FROM sky_shot_questions q WHERE ${status ? db`q.status = ${status}` : db`true`} ORDER BY q.seq`;
      return { questions: rows.map((row) => summary(row, row.used_on, row.pending)) };
    },

    async question(id: string) {
      const [row] = await db<QuestionRow[]>`SELECT id, status, source, content, note, version, updated_at FROM sky_shot_questions WHERE id = ${id}`;
      if (!row) throw new NotFoundError('Question not found');
      const parsed = questionContentSchema.safeParse(row.content);
      return { id: row.id, status: row.status, source: row.source, note: row.note, version: row.version, content: row.content, problems: parsed.success ? problemsOf(id, parsed.data) : ['The stored question is not in the shape expected'] };
    },

    async createQuestion(body: z.infer<typeof createQuestionBodySchema>, userId: string | null) {
      const id = body.id ?? slugOf(body.content.question.en);
      if (body.status === 'ready') {
        const problems = problemsOf(id, body.content);
        if (problems.length) throw new ValidationError(`Not ready to be played: ${problems.join('; ')}`);
      }
      const [row] = await db<Array<{ id: string }>>`
        INSERT INTO sky_shot_questions (id, status, source, content, note, updated_by)
        VALUES (${id}, ${body.status}, ${body.source}, ${db.json(body.content as never)}, ${body.note}, ${userId})
        ON CONFLICT (id) DO NOTHING RETURNING id`;
      if (!row) throw new ConflictError('A question with this id already exists');
      return { id };
    },

    async updateQuestion(id: string, body: z.infer<typeof updateQuestionBodySchema>, userId: string | null) {
      const out = await db.begin(async (transaction) => {
        const tx = transaction as unknown as Db;
        await lockContent(tx);
        return saveQuestion(tx, id, body.version, body, userId);
      });
      if (out.days) deps.contentStale();
      return { id, version: out.saved.version, daysUpdated: out.days };
    },

    /** The stored days from today on, each with its seven questions, and how many ready questions wait for a day. */
    async days() {
      const today = releaseDay(deps.now());
      const rows = await db<Array<{ day: string; number: number; prompts: { prompts?: Array<Partial<SkyShotPrompt>> } }>>`
        SELECT day::text AS day, number, prompts FROM sky_shot_days WHERE day >= ${today} ORDER BY day LIMIT 120`;
      const [waiting] = await db<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM sky_shot_questions q WHERE q.status = 'ready'
          AND NOT EXISTS (SELECT 1 FROM sky_shot_days d WHERE d.prompts->'prompts' @> jsonb_build_array(jsonb_build_object('id', q.id)))`;
      return {
        today, perDay: KICKS_PER_DAY, waiting: waiting?.n ?? 0,
        days: rows.map((row) => ({
          day: row.day, number: row.number, locked: row.day <= today,
          kicks: (row.prompts.prompts ?? []).map((p) => ({ id: p.id ?? '', question: p.question ?? { en: '' }, answers: p.answers?.length ?? 0, open: p.open === true })),
        })),
      };
    },

    async buildDays(count: number) {
      const outcome = await buildDays(db, { count, dryRun: false });
      if (outcome.built) deps.contentStale();
      return outcome;
    },

    /** Puts another ready, unused question in one kick of a day after today. */
    async swap(day: string, kick: number, questionId: string) {
      const today = releaseDay(deps.now());
      if (day <= today) throw new ValidationError('Only a day after today can be changed');
      await db.begin(async (transaction) => {
        const tx = transaction as unknown as Db;
        await lockContent(tx);
        const [row] = await tx<Array<{ prompts: { prompts: SkyShotPrompt[] } }>>`SELECT prompts FROM sky_shot_days WHERE day = ${day} FOR UPDATE`;
        if (!row) throw new NotFoundError('Day not found');
        const [question] = await tx<Array<{ id: string; content: unknown; status: Status }>>`SELECT id, content, status FROM sky_shot_questions WHERE id = ${questionId}`;
        const prompt = question?.status === 'ready' ? promptOf(question) : null;
        if (!prompt) throw new ValidationError('That question is not ready to be played');
        const [used] = await tx<Array<{ day: string }>>`SELECT day::text AS day FROM sky_shot_days WHERE prompts->'prompts' @> ${tx.json([{ id: questionId }] as never)} LIMIT 1`;
        if (used) throw new ValidationError(`That question is already in the day of ${used.day}`);
        const pack = packOf(row.prompts.prompts.map((p, i) => (i === kick ? prompt : p)));
        await tx`UPDATE sky_shot_days SET prompts = ${tx.json(pack as never)}, content_version = ${contentHash(pack)} WHERE day = ${day}`;
      });
      deps.contentStale();
      return { day, kick, questionId };
    },

    /** What the judge decided, newest first: answers players typed that the stored lists did not know. */
    async judgements(query: z.infer<typeof judgementsQuerySchema>) {
      const rows = await db<Array<{ id: string; question_id: string; question: unknown; typed: string; fits: boolean; name: string | null; tier: number | null; answer_id: string | null; refused: boolean; asked: number; review: string; created_at: Date }>>`
        SELECT j.id, j.question_id, q.content->'question' AS question, j.typed, j.fits, j.name, j.tier, j.answer_id, j.refused, j.asked, j.review, j.created_at
        FROM sky_shot_judgements j JOIN sky_shot_questions q ON q.id = j.question_id
        WHERE ${query.review === 'pending' ? db`j.review = 'pending'` : db`true`} AND ${query.questionId ? db`j.question_id = ${query.questionId}` : db`true`}
        ORDER BY j.refused DESC, j.fits DESC, j.asked DESC, j.created_at DESC LIMIT 300`;
      return {
        judgements: rows.map((row) => ({
          id: row.id, questionId: row.question_id, question: row.question, typed: row.typed, fits: row.fits, name: row.name, tier: row.tier,
          knownAnswer: row.answer_id, refused: row.refused, asked: row.asked, review: row.review, at: row.created_at.toISOString(),
        })),
      };
    },

    async decideJudgement(id: string, body: z.infer<typeof decideJudgementBodySchema>, userId: string | null) {
      const out = await db.begin(async (transaction) => {
        const tx = transaction as unknown as Db;
        await lockContent(tx);
        const [row] = await tx<Array<{ question_id: string; typed: string; fits: boolean; name: string | null; tier: number | null }>>`
          SELECT question_id, typed, fits, name, tier FROM sky_shot_judgements WHERE id = ${id} FOR UPDATE`;
        if (!row) throw new NotFoundError('Judgement not found');
        if (body.action === 'agree') {
          await tx`UPDATE sky_shot_judgements SET review = 'confirmed', reviewed_by = ${userId}, reviewed_at = now() WHERE id = ${id}`;
          return 0;
        }
        const fits = body.action === 'merge' ? true : body.fits ?? row.fits;
        const name = body.name ?? row.name;
        const tier = body.tier ?? row.tier ?? 2;
        if (fits && !name) throw new ValidationError('Say what the answer is');
        let days = 0;
        if (body.action === 'merge') {
          const [question] = await tx<Array<{ content: unknown; version: number }>>`SELECT content, version FROM sky_shot_questions WHERE id = ${row.question_id} FOR UPDATE`;
          const content = questionContentSchema.parse(question!.content);
          days = (await saveQuestion(tx, row.question_id, question!.version, { content: mergeAnswer(row.question_id, content, { typed: row.typed, name: name!, tier }) }, userId)).days;
        }
        await tx`
          UPDATE sky_shot_judgements SET fits = ${fits}, name = ${name}, tier = ${fits ? tier : null}, refused = false, answer_id = NULL,
            review = ${body.action === 'merge' ? 'merged' : 'changed'}, reviewed_by = ${userId}, reviewed_at = now()
          WHERE id = ${id}`;
        return days;
      });
      if (out) deps.contentStale();
      return { id, daysUpdated: out };
    },
  };
}

export const skyShotHq = createSkyShotHq({ sql: sql as unknown as Db, now: () => new Date(), contentStale: () => skyShotContent.invalidate() });

const userId = (req: Request) => req.user?.id ?? null;

export const skyShotHqController = {
  async questions(req: Request, res: Response): Promise<void> {
    res.json(await skyShotHq.questions((req.validated.query as z.infer<typeof listQuestionsQuerySchema>).status));
  },
  async question(req: Request, res: Response): Promise<void> {
    res.json(await skyShotHq.question((req.validated.params as { id: string }).id));
  },
  async createQuestion(req: Request, res: Response): Promise<void> {
    res.status(201).json(await skyShotHq.createQuestion(req.validated.body as z.infer<typeof createQuestionBodySchema>, userId(req)));
  },
  async updateQuestion(req: Request, res: Response): Promise<void> {
    res.json(await skyShotHq.updateQuestion((req.validated.params as { id: string }).id, req.validated.body as z.infer<typeof updateQuestionBodySchema>, userId(req)));
  },
  async days(_req: Request, res: Response): Promise<void> {
    res.json(await skyShotHq.days());
  },
  async buildDays(req: Request, res: Response): Promise<void> {
    res.json(await skyShotHq.buildDays((req.validated.body as z.infer<typeof buildDaysBodySchema>).days));
  },
  async swap(req: Request, res: Response): Promise<void> {
    const body = req.validated.body as z.infer<typeof swapBodySchema>;
    res.json(await skyShotHq.swap((req.validated.params as { day: string }).day, body.kick, body.questionId));
  },
  async judgements(req: Request, res: Response): Promise<void> {
    res.json(await skyShotHq.judgements(req.validated.query as z.infer<typeof judgementsQuerySchema>));
  },
  async decideJudgement(req: Request, res: Response): Promise<void> {
    res.json(await skyShotHq.decideJudgement((req.validated.params as { id: string }).id, req.validated.body as z.infer<typeof decideJudgementBodySchema>, userId(req)));
  },
};
