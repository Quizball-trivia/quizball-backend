import type { Request, Response } from 'express';
import type { Sql } from 'postgres';
import { z } from 'zod';
import { ConflictError, NotFoundError, ValidationError } from '../../core/errors.js';
import { sql } from '../../db/index.js';
import { releaseDay } from '../daily/daily.calendar.js';
import { checksEnabled } from '../open-answers/open-answers.check.js';
import { writeNames, type NameWriter } from '../open-answers/open-answers.names.js';
import { takeCheck } from '../open-answers/open-answers.budget.js';
import { canonical } from '../pistas/pistas.seed.js';
import { mergeAnswer, missingLanguages, problemsOf, questionContentSchema, slugOf, type QuestionContent } from './sky-shot.library.js';
import { approvedAsItStands, editDetail, logChange, originOf, reviewsOf, type Actor } from './sky-shot.origin.js';
import { answerKey, buildMatcher } from './sky-shot.match.js';
import { isPeople, KICKS_PER_DAY, TIERS, type SkyShotPack, type SkyShotPrompt } from './sky-shot.rules.js';
import { RANKED_START } from './sky-shot.days.js';
import { buildDays, contentHash, isPlayable, lockContent, packOf, promptOf, reviewedEnough } from './sky-shot.seed.js';
import { askedBefore, printOf, repeatsAmong } from './sky-shot.repeats.js';
import { unusedPlayable } from './sky-shot.builder.js';
import { skyShotContent } from './sky-shot.service.js';

/**
 * Sky Shot in HQ: the question library (write, change, check, drop), the days built from it, and what the judge said
 * of answers the stored lists did not know. A change to a question reaches every day after today that holds it; today
 * and the past keep what was played (a new spelling still reaches today's players through the stored verdicts).
 */
const idSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{1,78}[a-z0-9]$/, 'Lower-case letters, digits and hyphens');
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
export const swapBodySchema = z.object({ kick: z.number().int().min(0).max(KICKS_PER_DAY - 1), questionId: idSchema,
  /** The question the editor saw in that place: a change someone else made meanwhile is not overwritten. */
  replaces: idSchema,
}).strict();
export const judgementsQuerySchema = z.object({ review: z.enum(['pending', 'all']).default('pending'), questionId: idSchema.optional() });
export const judgementParamSchema = z.object({ id: z.string().uuid() });
export const decideJudgementBodySchema = z.object({
  /** agree: the verdict stands; set: HQ gives the verdict; merge: the answer (or the spelling) goes into the question's list. */
  action: z.enum(['agree', 'set', 'merge']),
  /** The verdict as the editor saw it (`rev` of the list): one decided meanwhile is not overwritten. */
  rev: z.number().int(),
  fits: z.boolean().optional(),
  name: z.string().trim().min(1).max(120).optional(),
  tier: z.number().int().min(0).max(TIERS - 1).optional(),
}).strict();

type Db = Sql;
interface QuestionRow { id: string; status: Status; source: string; content: unknown; note: string; version: number; updated_at: Date; origin: unknown }

interface ChangeRow { id: string; at: Date; question_id: string; actor: string; kind: string; detail: string; source_url: string | null }
const changeOf = (row: ChangeRow) => ({ id: String(row.id), at: row.at.toISOString(), questionId: row.question_id, actor: row.actor, kind: row.kind, detail: row.detail, source: row.source_url });

const summary = (row: QuestionRow, usedOn: string | null, pending: number) => {
  const content = row.content as Partial<QuestionContent>;
  const answers = Array.isArray(content.answers) ? content.answers : [];
  return {
    // How many answers sit at each rarity, and which languages the question or any of its answers lacks.
    tiers: Array.from({ length: TIERS }, (_, tier) => answers.filter((a) => a.tier === tier).length),
    missingLanguages: missingLanguages({ question: content.question, answers }),
    id: row.id, status: row.status, source: row.source, kind: content.kind ?? 'other', question: content.question ?? { en: '' }, open: content.open === true,
    answers: answers.length, note: row.note, version: row.version, usedOn, pendingJudgements: pending, updatedAt: row.updated_at.toISOString(),
    reviews: reviewsOf(originOf(row.origin), row.content),
  };
};

/** Stores a changed day; false when it has begun by the database clock or someone already plays it. */
async function writeDay(tx: Db, day: string, pack: SkyShotPack): Promise<boolean> {
  // The day's row first, alone: a game starting it holds it (FOR SHARE) until its run is in, and the update below, a
  // statement of its own, then sees that run.
  await tx`SELECT 1 FROM sky_shot_days WHERE day = ${day} FOR UPDATE`;
  const rows = await tx`
    UPDATE sky_shot_days d SET prompts = ${tx.json(pack as never)}, content_version = ${contentHash(pack)}
    WHERE d.day = ${day} AND (d.day::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires') > clock_timestamp() AND NOT EXISTS (SELECT 1 FROM sky_shot_runs r WHERE r.day = d.day)
    RETURNING d.day`;
  return rows.length > 0;
}

/** Rewrites every day after today that holds the question with its new content (under the content lock). */
async function republish(tx: Db, id: string, content: QuestionContent, today: string): Promise<number> {
  const days = await tx<Array<{ day: string; prompts: { prompts: SkyShotPrompt[] } }>>`
    SELECT day::text AS day, prompts FROM sky_shot_days WHERE day > ${today} AND prompts->'prompts' @> ${tx.json([{ id }] as never)} ORDER BY day`;
  for (const row of days) {
    const pack = packOf(row.prompts.prompts.map((prompt) => (prompt.id === id ? { ...content, id } as SkyShotPrompt : prompt)));
    if (!(await writeDay(tx, row.day, pack))) throw new ConflictError(`The day of ${row.day} has begun: save again`);
  }
  return days.length;
}

/** A verdict's revision: changes whenever a person or the learner changes it, not when one more player types it. */
const revision = (db: Db) => db`hashtext(concat_ws('|', j.review, j.fits, j.unsure, j.refused, j.name, j.tier))`;
/** What a question asks, apart from its answers. */
export type Basis = Pick<QuestionContent, 'question' | 'rule' | 'kind' | 'open'>;
export const basisOf = ({ question, rule, kind, open }: QuestionContent): Basis => ({ question, rule, kind, open });

const sameAsk = (before: QuestionContent, after: QuestionContent): boolean =>
  before.question.en === after.question.en && before.rule === after.rule && before.kind === after.kind && before.open === after.open;

/**
 * Whether `after` changes nothing two reviewers read except by taking answers out: the same question, rule, kind and
 * closed or open list, and every English answer was there before. A person may drop a wrong answer from a Ready question;
 * anything else is read again. Taking in a player's answer (a person in HQ, or two separate looks) may also add one.
 */
function allowedOnReady(before: QuestionContent, after: QuestionContent, takingIn: boolean): boolean {
  if (!sameAsk(before, after)) return false;
  if (takingIn) return true;
  const had = new Set(before.answers.map((a) => a.name.en));
  return after.answers.every((a) => had.has(a.name.en));
}

export function createSkyShotHq(deps: { sql: Db; now: () => Date; contentStale: () => void; writeNames: NameWriter }) {
  const db = deps.sql;

  async function saveQuestion(tx: Db, id: string, version: number, change: { content?: QuestionContent; status?: Status; note?: string; takingIn?: boolean }, userId: string | null, actor: Actor = 'hq') {
    const [row] = await tx<QuestionRow[]>`SELECT id, status, source, content, note, version, updated_at, origin FROM sky_shot_questions WHERE id = ${id} FOR UPDATE`;
    if (!row) throw new NotFoundError('Question not found');
    if (row.version !== version) throw new ConflictError('Someone changed this question; reload it');
    const content = change.content ?? (row.content as QuestionContent);
    const status = change.status ?? row.status;
    if (status === 'ready') {
      const problems = problemsOf(id, content);
      if (problems.length) throw new ValidationError(`Not ready to be played: ${problems.join('; ')}`);
      // Written by a person (owner, HQ): theirs to approve. Built by agents: only as both reviewers approved it.
      if (row.source === 'agent' && (row.status !== 'ready' || !allowedOnReady(row.content as QuestionContent, content, change.takingIn === true)) && !approvedAsItStands(originOf(row.origin), content)) {
        throw new ValidationError('Not approved by two reviewers as it stands: the question, its rule or its English answers changed since, or a reviewer asked for changes');
      }
    }
    const [used] = await tx<Array<{ day: string }>>`SELECT day::text AS day FROM sky_shot_days WHERE prompts->'prompts' @> ${tx.json([{ id }] as never)} ORDER BY day LIMIT 1`;
    if (used && status !== 'ready') throw new ValidationError(`It is in the day of ${used.day}: swap it out of that day first`);
    const [saved] = await tx<QuestionRow[]>`
      UPDATE sky_shot_questions SET content = ${tx.json(content as never)}, status = ${status}, note = ${change.note ?? row.note}, version = version + 1, updated_by = ${userId}
      WHERE id = ${id} RETURNING id, status, source, content, note, version, updated_at, origin`;
    // An answer taken in from the judge writes its own line.
    const did = actor === 'hq'
      ? [status !== row.status && `marked ${status}`, change.content && editDetail(row.content as QuestionContent, change.content), change.note !== undefined && change.note !== row.note && 'note changed'].filter(Boolean).join('; ')
      : '';
    if (did) await logChange(tx, { questionId: id, actor, kind: 'edit', detail: did, userId, before: change.content ? row.content as QuestionContent : null });
    const days = change.content ? await republish(tx, id, content, releaseDay(deps.now())) : 0;
    return { saved, days };
  }

  return {
    async questions(status?: Status) {
      const rows = await db<Array<QuestionRow & { used_on: string | null; pending: number }>>`
        SELECT q.id, q.status, q.source, q.content, q.note, q.version, q.updated_at, q.origin,
          (SELECT min(d.day)::text FROM sky_shot_days d WHERE d.prompts->'prompts' @> jsonb_build_array(jsonb_build_object('id', q.id))) AS used_on,
          (SELECT count(*)::int FROM sky_shot_judgements j WHERE j.question_id = q.id AND j.review = 'pending') AS pending
        FROM sky_shot_questions q WHERE ${status ? db`q.status = ${status}` : db`true`} ORDER BY q.seq`;
      return { questions: rows.map((row) => summary(row, row.used_on, row.pending)) };
    },

    async question(id: string) {
      const [row] = await db<QuestionRow[]>`SELECT id, status, source, content, note, version, updated_at, origin FROM sky_shot_questions WHERE id = ${id}`;
      if (!row) throw new NotFoundError('Question not found');
      const origin = originOf(row.origin);
      const changes = await db<ChangeRow[]>`SELECT id, at, question_id, actor, kind, detail, source_url FROM sky_shot_changes WHERE question_id = ${id} ORDER BY at DESC, id DESC LIMIT 100`;
      const parsed = questionContentSchema.safeParse(row.content);
      // As parsed: optional fields (other spellings) come with their defaults, so an editor never meets them missing.
      return { id: row.id, status: row.status, source: row.source, note: row.note, version: row.version, content: parsed.success ? parsed.data : row.content, origin: { ...origin, reviews: reviewsOf(origin, row.content) }, changes: changes.map(changeOf), problems: parsed.success ? problemsOf(id, parsed.data) : ['The stored question is not in the shape expected'] };
    },

    async createQuestion(body: z.infer<typeof createQuestionBodySchema>, userId: string | null) {
      const id = body.id ?? slugOf(body.content.question.en);
      if (body.status === 'ready' && body.source === 'agent') throw new ValidationError('A question built by agents is loaded with its reviews, as a draft or approved by two reviewers');
      if (body.status === 'ready') {
        const problems = problemsOf(id, body.content);
        if (problems.length) throw new ValidationError(`Not ready to be played: ${problems.join('; ')}`);
      }
      const [row] = await db<Array<{ id: string }>>`
        INSERT INTO sky_shot_questions (id, status, source, content, note, updated_by)
        VALUES (${id}, ${body.status}, ${body.source}, ${db.json(body.content as never)}, ${body.note}, ${userId})
        ON CONFLICT (id) DO NOTHING RETURNING id`;
      if (!row) throw new ConflictError('A question with this id already exists');
      await logChange(db, { questionId: id, actor: body.source === 'agent' ? 'pipeline' : 'hq', kind: 'question', detail: `new question with ${body.content.answers.length} answers`, userId });
      return { id };
    },

    async updateQuestion(id: string, body: z.infer<typeof updateQuestionBodySchema>, userId: string | null) {
      const out = await db.begin(async (transaction) => {
        const tx = transaction as unknown as Db;
        await lockContent(tx);
        return saveQuestion(tx, id, body.version, { content: body.content, status: body.status, note: body.note }, userId);
      });
      if (out.days) deps.contentStale();
      return { id, version: out.saved.version, daysUpdated: out.days };
    },

    /** The stored days from today on, each with its seven questions, and how many ready questions wait for a day. */
    async days() {
      const today = releaseDay(deps.now());
      const rows = await db<Array<{ day: string; number: number; prompts: { prompts?: Array<Partial<SkyShotPrompt>> } }>>`
        SELECT day::text AS day, number, prompts FROM sky_shot_days WHERE day >= ${today} ORDER BY day LIMIT 120`;
      // Counted as the build counts: a question that lacks a language is left out of every day.
      const waiting = await unusedPlayable(db);
      return {
        today, startsOn: RANKED_START, perDay: KICKS_PER_DAY, waiting, liveCheck: checksEnabled(),
        days: rows.map((row) => ({
          day: row.day, number: row.number, locked: row.day <= today,
          kicks: (row.prompts.prompts ?? []).map((p) => ({ id: p.id ?? '', question: p.question ?? { en: '' }, answers: p.answers?.length ?? 0, open: p.open === true })),
        })),
      };
    },

    async buildDays(count: number) {
      const outcome = await buildDays(db, { count, dryRun: false, now: deps.now() });
      if (outcome.built) deps.contentStale();
      return outcome;
    },

    /** Puts another ready, unused question in one kick of a day after today. */
    async swap(day: string, kick: number, questionId: string, replaces: string, userId: string | null = null) {
      if (day <= releaseDay(deps.now())) throw new ValidationError('Only a day after today can be changed');
      // Read before the lock is taken, so that nobody waits for it.
      await askedBefore(db);
      await db.begin(async (transaction) => {
        const tx = transaction as unknown as Db;
        await lockContent(tx);
        const [row] = await tx<Array<{ prompts: { prompts: SkyShotPrompt[] } }>>`SELECT prompts FROM sky_shot_days WHERE day = ${day} FOR UPDATE`;
        if (!row) throw new NotFoundError('Day not found');
        if (row.prompts.prompts[kick]?.id !== replaces) throw new ConflictError('Someone changed this day; reload it');
        const [question] = await tx<Array<{ id: string; content: unknown; status: Status; source: string; origin: unknown }>>`SELECT id, content, status, source, origin FROM sky_shot_questions WHERE id = ${questionId}`;
        const prompt = question?.status === 'ready' && isPlayable(question) && reviewedEnough(question) ? promptOf(question) : null;
        if (!prompt) throw new ValidationError('That question is not ready to be played');
        const [used] = await tx<Array<{ day: string }>>`SELECT day::text AS day FROM sky_shot_days WHERE prompts->'prompts' @> ${tx.json([{ id: questionId }] as never)} LIMIT 1`;
        if (used) throw new ValidationError(`That question is already in the day of ${used.day}`);
        const twin = (await repeatsAmong([printOf(questionId, question.content)], (await askedBefore(tx)).filter((a) => a.print.id !== replaces || a.show !== null))).get(questionId);
        if (twin) throw new ValidationError(`That question asks the same as ${twin.print.id}, ${twin.show ? `in the show of ${twin.show}` : `in the day of ${twin.day}`}`);
        const pack = packOf(row.prompts.prompts.map((p, i) => (i === kick ? prompt : p)));
        if (!(await writeDay(tx, day, pack))) throw new ConflictError('That day has begun');
        await logChange(tx, { questionId, actor: 'hq', kind: 'edit', detail: `put in the day of ${day}, kick ${kick + 1}, instead of ${replaces}`, userId });
        await logChange(tx, { questionId: replaces, actor: 'hq', kind: 'edit', detail: `taken out of the day of ${day} for ${questionId}`, userId });
      });
      deps.contentStale();
      return { day, kick, questionId };
    },

    /** What the judge decided, newest first: answers players typed that the stored lists did not know. */
    async judgements(query: z.infer<typeof judgementsQuerySchema>) {
      const rows = await db<Array<{ id: string; question_id: string; question: unknown; typed: string; fits: boolean; name: string | null; tier: number | null; answer_id: string | null; refused: boolean; unsure: boolean; searched: boolean; source_url: string | null; asked: number; review: string; rev: number; created_at: Date }>>`
        SELECT j.id, ${revision(db)} AS rev, j.question_id, q.content->'question' AS question, j.typed, j.fits, j.name, j.tier, j.answer_id, j.refused, j.unsure, j.searched, j.source_url, j.asked, j.review, j.created_at
        FROM sky_shot_judgements j JOIN sky_shot_questions q ON q.id = j.question_id
        WHERE ${query.review === 'pending' ? db`j.review = 'pending'` : db`true`} AND ${query.questionId ? db`j.question_id = ${query.questionId}` : db`true`}
        ORDER BY j.refused DESC, j.unsure DESC, j.fits DESC, j.asked DESC, j.created_at DESC LIMIT 300`;
      return {
        judgements: rows.map((row) => ({
          id: row.id, questionId: row.question_id, question: row.question, typed: row.typed, fits: row.fits, name: row.name, tier: row.tier,
          knownAnswer: row.answer_id, refused: row.refused, unsure: row.unsure, searched: row.searched, source: row.source_url, asked: row.asked, review: row.review, rev: row.rev, at: row.created_at.toISOString(),
        })),
      };
    },

    async decideJudgement(id: string, body: z.infer<typeof decideJudgementBodySchema>, userId: string | null) {
      if (body.action === 'merge') return { id, daysUpdated: (await takeIn(id, body, userId, 'hq', { rev: body.rev })) ?? 0 };
      await db.begin(async (transaction) => {
        const tx = transaction as unknown as Db;
        const [row] = await tx<Array<{ question_id: string; typed: string; fits: boolean; name: string | null; tier: number | null; rev: number; content: unknown }>>`
          SELECT j.question_id, j.typed, j.fits, j.name, j.tier, ${revision(tx)} AS rev, q.content
          FROM sky_shot_judgements j JOIN sky_shot_questions q ON q.id = j.question_id WHERE j.id = ${id} FOR UPDATE OF j`;
        if (!row) throw new NotFoundError('Judgement not found');
        if (row.rev !== body.rev) throw new ConflictError('This answer was decided meanwhile; reload it');
        if (body.action === 'agree') {
          await tx`UPDATE sky_shot_judgements SET review = 'confirmed', reviewed_by = ${userId}, reviewed_at = now() WHERE id = ${id}`;
          await logChange(tx, { questionId: row.question_id, actor: 'hq', kind: 'settled', detail: `${row.name ?? row.typed}: ${row.fits ? 'right' : 'wrong'}, confirmed`, userId });
          return;
        }
        const fits = body.fits ?? row.fits;
        const name = body.name ?? row.name;
        if (fits && !name) throw new ValidationError('Say what the answer is');
        // A closed list counts only what it holds: accepting an answer it lacks would still be refused to every player.
        // Players are scored against the list of the day that holds the question (fixed once it starts), else the library's.
        const [held] = await tx<Array<{ prompt: unknown }>>`
          SELECT p AS prompt FROM sky_shot_days d, jsonb_array_elements(d.prompts->'prompts') p
          WHERE d.prompts->'prompts' @> ${tx.json([{ id: row.question_id }] as never)} AND p->>'id' = ${row.question_id} ORDER BY d.day LIMIT 1`;
        const { id: _id, ...dayPrompt } = (held?.prompt ?? {}) as Record<string, unknown>;
        const question = questionContentSchema.safeParse(held ? dayPrompt : row.content);
        if (fits && name && question.success && !question.data.open && buildMatcher(question.data.answers, isPeople(question.data.kind)).identify(name) === null) {
          throw new ValidationError('This question has a closed list: a right answer counts only once it is in the list. Use "Add to the list".');
        }
        await tx`
          UPDATE sky_shot_judgements SET fits = ${fits}, name = ${name}, tier = ${fits ? body.tier ?? row.tier ?? 2 : null}, refused = false, unsure = false, answer_id = NULL,
            review = 'changed', reviewed_by = ${userId}, reviewed_at = now()
          WHERE id = ${id}`;
        await logChange(tx, { questionId: row.question_id, actor: 'hq', kind: 'settled', detail: `${name ?? row.typed}: ${fits ? 'right' : 'wrong'}`, userId });
      });
      return { id, daysUpdated: 0 };
    },

    /** For the learner: the same as HQ's "add to the list", with the page that proved it. */
    async learned(id: string, answer: { name: string; tier: number; source: string | null; answerId?: string }, basis: Basis): Promise<boolean> {
      return (await takeIn(id, answer, null, 'learner', { basis })) !== null;
    },

    /** An answer's name in every other language, written by a model; null when it could not be done now. */
    names: (content: Pick<QuestionContent, 'question' | 'rule' | 'kind'>, name: string) => deps.writeNames({ question: content.question.en, rule: content.rule, kind: content.kind }, name),

    /**
     * Puts a proved new answer into the list of a day to come, in the caller's transaction. `same` says whether a question is
     * still the one that was judged, read from the locked rows. A text: why it stays out, for good.
     */
    async addProved(tx: Db, at: { day: string; kick: number }, answer: { name: string; names: Record<string, string>; tier: number; source: string; check: string }, same: (question: QuestionContent) => boolean): Promise<{ questionId: string; answerId: string } | string> {
      await lockContent(tx);
      const [row] = await tx<Array<{ prompt: unknown }>>`SELECT prompts -> 'prompts' -> ${at.kick}::int AS prompt FROM sky_shot_days WHERE day = ${at.day} FOR UPDATE`;
      if (!row || at.day <= releaseDay(deps.now())) return 'the day has begun';
      const { id, ...asked } = (row.prompt ?? {}) as Record<string, unknown>;
      const played = questionContentSchema.safeParse(asked);
      const [question] = typeof id === 'string' ? await tx<Array<{ content: unknown; version: number; origin: unknown }>>`SELECT content, version, origin FROM sky_shot_questions WHERE id = ${id} FOR UPDATE` : [];
      const held = questionContentSchema.safeParse(question?.content);
      if (!question || !played.success || !held.success || ![played.data, held.data].every((q) => q.open && same(q))) return 'the question is not the one that was judged any more';
      const content = held.data;
      const settled = await tx<Array<{ key: string; name: string | null }>>`SELECT key, name FROM sky_shot_judgements WHERE question_id = ${id as string} AND NOT fits AND review <> 'pending'`;
      if (settled.some((s) => [s.key, answerKey(s.name ?? '')].includes(answerKey(answer.name)))) return 'a person has said no to it';
      const matcher = buildMatcher(content.answers, isPeople(content.kind));
      // A person is found by the end of his name too, which must not become another one's.
      const ends = (text: string) => { const words = text.split(/\s+/).filter(Boolean); return isPeople(content.kind) ? words.map((_, i) => words.slice(i).join(' ')) : [text]; };
      if ([answer.name, ...Object.values(answer.names)].flatMap(ends).some((text) => matcher.exact(text) !== null)) return 'one of its names is on the list already';
      const merged = mergeAnswer(id as string, content, { typed: answer.name, name: answer.name, tier: answer.tier, names: answer.names });
      const answerId = merged.answers.at(-1)!.id;
      const { days } = await saveQuestion(tx, id as string, question.version, { content: merged, takingIn: true }, null, 'pipeline');
      if (!days) throw new ConflictError('No day holds this question any more');
      const origin = originOf(question.origin);
      await tx`UPDATE sky_shot_questions SET origin = ${tx.json({ ...origin, answers: { ...origin.answers, [answerId]: { from: ['pages'], fact: answer.name, check: answer.check } } } as never)} WHERE id = ${id as string}`;
      await logChange(tx, { questionId: id as string, actor: 'pipeline', kind: 'answer', detail: answer.name, source: answer.source });
      return { questionId: id as string, answerId };
    },

    /** Takes such an answer out again, whatever was added to it since. False: a day that has begun, or is over, holds it. */
    async dropProved(tx: Db, questionId: string, answerId: string): Promise<boolean> {
      await lockContent(tx);
      const [begun] = await tx`SELECT 1 FROM sky_shot_days WHERE day <= ${releaseDay(deps.now())} AND prompts->'prompts' @> ${tx.json([{ id: questionId }] as never)}`;
      if (begun) return false;
      const [question] = await tx<Array<{ content: unknown; version: number }>>`SELECT content, version FROM sky_shot_questions WHERE id = ${questionId} FOR UPDATE`;
      const content = questionContentSchema.parse(question?.content);
      const out = content.answers.find((a) => a.id === answerId);
      if (!out) return true;
      await saveQuestion(tx, questionId, question!.version, { content: { ...content, answers: content.answers.filter((a) => a !== out) } }, null, 'pipeline');
      await logChange(tx, { questionId, actor: 'pipeline', kind: 'edit', detail: `${out.name.en} taken out again` });
      return true;
    },

    /** How the lists grow: for each of the last days what players typed that no list knew, and what was added; and the latest changes. */
    async progress(days = 14) {
      const perDay = await db<Array<{ day: string; games: number; unknown: number; searched: number; answers: number; spellings: number; questions: number; edits: number }>>`
        WITH d AS (SELECT generate_series((now() AT TIME ZONE 'Asia/Tbilisi')::date - ${days - 1}::int, (now() AT TIME ZONE 'Asia/Tbilisi')::date, interval '1 day')::date AS day),
        since AS (SELECT ((now() AT TIME ZONE 'Asia/Tbilisi')::date - ${days - 1}::int)::timestamp AT TIME ZONE 'Asia/Tbilisi' AS t),
        r AS (SELECT (created_at AT TIME ZONE 'Asia/Tbilisi')::date AS day, count(*)::int AS n FROM sky_shot_runs, since WHERE created_at >= since.t GROUP BY 1),
        j AS (SELECT (created_at AT TIME ZONE 'Asia/Tbilisi')::date AS day, count(*)::int AS n, count(*) FILTER (WHERE searched)::int AS searched FROM sky_shot_judgements, since WHERE created_at >= since.t GROUP BY 1),
        c AS (
          SELECT (at AT TIME ZONE 'Asia/Tbilisi')::date AS day, count(*) FILTER (WHERE kind = 'answer')::int AS answers, count(*) FILTER (WHERE kind = 'spelling')::int AS spellings,
            count(*) FILTER (WHERE kind = 'question')::int AS questions, count(*) FILTER (WHERE kind = 'edit')::int AS edits
          FROM sky_shot_changes, since WHERE at >= since.t GROUP BY 1)
        SELECT d.day::text AS day, coalesce(r.n, 0) AS games, coalesce(j.n, 0) AS unknown, coalesce(j.searched, 0) AS searched,
          coalesce(c.answers, 0) AS answers, coalesce(c.spellings, 0) AS spellings, coalesce(c.questions, 0) AS questions, coalesce(c.edits, 0) AS edits
        FROM d LEFT JOIN r USING (day) LEFT JOIN j USING (day) LEFT JOIN c USING (day) ORDER BY d.day DESC`;
      const changes = await db<Array<ChangeRow & { question: unknown }>>`
        SELECT c.id, c.at, c.question_id, c.actor, c.kind, c.detail, c.source_url, q.content->'question' AS question
        FROM sky_shot_changes c JOIN sky_shot_questions q ON q.id = c.question_id ORDER BY c.at DESC, c.id DESC LIMIT 80`;
      const [total] = await db<Array<{ questions: number; answers: number; waiting: number }>>`
        SELECT count(*)::int AS questions, coalesce(sum(jsonb_array_length(content->'answers')), 0)::int AS answers,
          (SELECT count(*)::int FROM sky_shot_judgements WHERE review = 'pending' AND (unsure OR refused)) AS waiting
        FROM sky_shot_questions WHERE status <> 'dropped'`;
      return { total, perDay: [...perDay], changes: changes.map((row) => ({ ...changeOf(row), question: row.question })) };
    },
  };

  /**
   * Puts a judged answer, or its spelling, into the question's list and into the days to come; how many days it changed.
   * Null: the learner's verdict no longer stands (HQ decided it, or changed what the question asks, meanwhile).
   */
  async function takeIn(
    id: string, given: { name?: string; tier?: number; source?: string | null; answerId?: string }, userId: string | null, actor: Actor, seen: { rev?: number; basis?: Basis },
  ): Promise<number | null> {
    const [before] = await db<Array<{ typed: string; name: string | null; question_id: string; content: unknown }>>`
      SELECT j.typed, j.name, j.question_id, q.content FROM sky_shot_judgements j JOIN sky_shot_questions q ON q.id = j.question_id WHERE j.id = ${id}`;
    if (!before) throw new NotFoundError('Judgement not found');
    const name = given.name ?? before.name;
    if (!name) throw new ValidationError('Say what the answer is');
    const read = questionContentSchema.parse(before.content);
    const grows = (content: QuestionContent) => mergeAnswer(before.question_id, content, { typed: before.typed, name, tier: 2 }).answers.length > content.answers.length;
    // A new answer needs its name in every language: written by a model before the transaction, so no lock waits for it.
    const names = grows(read) ? await deps.writeNames({ question: read.question.en, rule: read.rule, kind: read.kind }, name) : null;
    if (grows(read) && !names) throw new ValidationError('Its name could not be written in every language just now. Try again, or add the answer by hand in the question.');
    const days = await db.begin(async (transaction) => {
      const tx = transaction as unknown as Db;
      await lockContent(tx);
      const [row] = await tx<Array<{ question_id: string; typed: string; tier: number | null; source_url: string | null; review: string; rev: number }>>`
        SELECT j.question_id, j.typed, j.tier, j.source_url, j.review, ${revision(tx)} AS rev FROM sky_shot_judgements j WHERE j.id = ${id} FOR UPDATE`;
      if (!row) throw new NotFoundError('Judgement not found');
      // Someone in HQ decided it meanwhile: theirs stands.
      if (actor === 'learner' && row.review !== 'pending') return null;
      if (seen.rev !== undefined && row.rev !== seen.rev) throw new ConflictError('This answer was decided meanwhile; reload it');
      const [question] = await tx<Array<{ content: unknown; version: number; origin: unknown }>>`SELECT content, version, origin FROM sky_shot_questions WHERE id = ${row.question_id} FOR UPDATE`;
      const content = questionContentSchema.parse(question!.content);
      if (seen.basis && canonical(basisOf(content)) !== canonical(seen.basis)) return null;
      // The answer the learner verified must still be in the list as it was: removed or replaced meanwhile, HQ decides.
      if (given.answerId && !content.answers.some((a) => a.id === given.answerId && a.name.en === name)) return null;
      const tier = given.tier ?? row.tier ?? 2;
      const merged = mergeAnswer(row.question_id, content, { typed: row.typed, name, tier, names, answerId: given.answerId });
      const isNew = merged.answers.length > content.answers.length;
      const source = given.source ?? row.source_url;
      const saved = await saveQuestion(tx, row.question_id, question!.version, { content: merged, takingIn: true }, userId, 'learner');
      if (isNew) {
        const proof = { from: ['players'], fact: `A player typed "${row.typed}"`, check: actor === 'hq' ? 'Added by a person in HQ' : 'Two separate looks agree' };
        const origin = originOf(question!.origin);
        await tx`UPDATE sky_shot_questions SET origin = ${tx.json({ ...origin, answers: { ...origin.answers, [merged.answers.at(-1)!.id]: { ...proof, check: source ? `${proof.check}: ${source}` : proof.check } } } as never)} WHERE id = ${row.question_id}`;
      }
      await logChange(tx, { questionId: row.question_id, actor, kind: isNew ? 'answer' : 'spelling', detail: isNew ? name : `${row.typed} = ${name}`, source, userId });
      await tx`
        UPDATE sky_shot_judgements SET fits = true, name = ${name}, tier = ${tier}, refused = false, unsure = false, answer_id = NULL,
          review = 'merged', reviewed_by = ${userId}, reviewed_at = now()
        WHERE id = ${id}`;
      return saved.days;
    });
    if (days) deps.contentStale();
    return days;
  }
}

/** Writing a new answer's names is a model call too: it has its own small share of the day's allowance. */
const NAMES_SHARE = 0.05;
export const skyShotHq = createSkyShotHq({
  sql: sql as unknown as Db, now: () => new Date(), contentStale: () => skyShotContent.invalidate(),
  writeNames: async (question, name) => ((await takeCheck('sky_shot_names', 'recall', NAMES_SHARE)) ? writeNames(question, name) : null),
});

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
    res.json(await skyShotHq.swap((req.validated.params as { day: string }).day, body.kick, body.questionId, body.replaces, userId(req)));
  },
  async judgements(req: Request, res: Response): Promise<void> {
    res.json(await skyShotHq.judgements(req.validated.query as z.infer<typeof judgementsQuerySchema>));
  },
  async progress(_req: Request, res: Response): Promise<void> {
    res.json(await skyShotHq.progress());
  },
  async decideJudgement(req: Request, res: Response): Promise<void> {
    res.json(await skyShotHq.decideJudgement((req.validated.params as { id: string }).id, req.validated.body as z.infer<typeof decideJudgementBodySchema>, userId(req)));
  },
};
