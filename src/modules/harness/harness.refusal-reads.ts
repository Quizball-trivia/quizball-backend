import { z } from 'zod';
import { sql, type TransactionSql } from '../../db/index.js';

// Refused answers read by two AI readers who never see our football database (job kind refusal_read). The computer that
// holds the football database hands in batches and takes the answers back; it alone decides what they mean. HQ only runs
// the readers, on the accounts its other agents use.

const AGENT = { gpt: 'refusal-reader-codex', claude: 'refusal-reader-claude' } as const;
type Maker = keyof typeof AGENT;
/** Below the work that fills games. */
const PRIORITY = 7;
/**
 * Batches of each maker that may wait or run at once: the readers share their accounts with every other agent. Each maker has
 * its own room: 24 that waited for a Claude account once took every place, and GPT, free, read nothing.
 */
const OPEN_AT_ONCE: Record<Maker, number> = { claude: 24, gpt: 12 };
const KEEP_DAYS = 14;

const id = z.string().regex(/^[a-f0-9]{16,40}$/);
const text = (max: number) => z.string().trim().min(1).max(max);
/** A question with the answers typed to it. `expected`: the one right answer; `listed`: the whole list, where the question has one. */
const questionSchema = z.object({
  ask: text(3_000), expected: text(120).optional(), listed: z.array(text(120)).max(80).optional(),
  answers: z.array(z.object({ id, typed: text(120) }).strict()).min(1).max(80),
}).strict();
const batchSchema = z.object({ id, reader: z.enum(['first', 'second']), avoid: z.array(text(80)).max(5).default([]), questions: z.array(questionSchema).min(1).max(80) }).strict()
  .refine((b) => b.questions.reduce((n, q) => n + q.answers.length, 0) <= 80, 'At most 80 answers in a batch');
export const refusalReadsBodySchema = z.object({ ask: z.array(batchSchema).max(12).default([]), take: z.array(id).max(200).default([]) }).strict()
  .refine((b) => new Set(b.ask.map((x) => x.id)).size === b.ask.length, 'A batch is handed in twice');
export type RefusalReadsBody = z.infer<typeof refusalReadsBodySchema>;

export interface RefusalRead { id: string; state: 'waiting' | 'answered' | 'lost'; model: string | null; answers: unknown[] }

/** Whose a model is, as the program that hands in tells it (verdicts.py, maker). */
const MODELS: Record<Maker, string> = { gpt: '^gpt', claude: '^(claude|sonnet|opus|haiku|fable)' };
const names = (avoid: readonly string[], maker: Maker) => avoid.some((m) => new RegExp(MODELS[maker]).test(m));
/** Pure: who reads a batch. A model it must not come to keeps its whole maker away: neither reader has a model of the other maker, so with the wrong one it would wait for ever. */
export const makerFor = ({ reader, avoid }: { reader: 'first' | 'second'; avoid: readonly string[] }): Maker =>
  names(avoid, 'gpt') ? 'claude' : names(avoid, 'claude') ? 'gpt' : reader === 'first' ? 'gpt' : 'claude';

export const refusalReads = {
  /** Takes new batches as far as there is room, and gives back what was read. The same batch twice is one. */
  async exchange(body: RefusalReadsBody, outer?: typeof sql): Promise<{ on: boolean; room: number; rooms: Record<Maker, number>; taken: string[]; reads: RefusalRead[] }> {
    const work = async (tx: typeof sql) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('harness_refusal_reads'))`;
      const [rules] = await tx<Array<{ on: boolean; perDay: number }>>`
        SELECT coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = 'refusals.on'), false) AS on,
               coalesce((SELECT (value #>> '{}')::int FROM harness.policies WHERE key = 'refusals.per_day'), 0) AS "perDay"`;
      // Those that stand with a reader who may not read them (an older server went by "first" and "second" alone).
      for (const [from, to] of [['gpt', 'claude'], ['claude', 'gpt']] as const) await tx`
        UPDATE harness.jobs j SET agent_slug = ${AGENT[to]}, not_before = now(), error = NULL WHERE j.kind = 'refusal_read' AND j.status = 'queued' AND j.agent_slug = ${AGENT[from]}
           AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(j.input -> 'avoid') m WHERE m ~ ${MODELS[from]}) AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(j.input -> 'avoid') m WHERE m ~ ${MODELS[to]})`;
      const [used] = await tx<Array<{ day: number } & Record<Maker, number>>>`
        SELECT count(*) FILTER (WHERE r.asked_at > now() - interval '24 hours')::int AS day,
               count(*) FILTER (WHERE r.answers IS NULL AND j.status IN ('queued', 'running') AND j.agent_slug = ${AGENT.claude})::int AS claude,
               count(*) FILTER (WHERE r.answers IS NULL AND j.status IN ('queued', 'running') AND j.agent_slug = ${AGENT.gpt})::int AS gpt
        FROM harness.refusal_reads r LEFT JOIN harness.jobs j ON j.id = r.job_id`;
      let left = rules!.on ? Math.max(0, rules!.perDay - used!.day) : 0;
      const open: Record<Maker, number> = { claude: used!.claude, gpt: used!.gpt };
      const roomOf = (m: Maker) => Math.max(0, Math.min(left, OPEN_AT_ONCE[m] - open[m]));
      const known = new Set((await tx<Array<{ id: string }>>`SELECT id FROM harness.refusal_reads WHERE id = ANY(${body.ask.map((b) => b.id)})`).map((r) => r.id));
      const taken: string[] = [];
      for (const batch of body.ask) {
        if (known.has(batch.id)) { taken.push(batch.id); continue; }
        const maker = makerFor(batch);
        // The next one may be for the other maker.
        if (roomOf(maker) <= 0) continue;
        const [job] = await tx<Array<{ id: string }>>`
          INSERT INTO harness.jobs (kind, agent_slug, priority, max_attempts, input)
          VALUES ('refusal_read', ${AGENT[maker]}, ${outer ? 9 : PRIORITY}, 2, ${tx.json({ items: batch.questions, avoid: batch.avoid } as never)}) RETURNING id`;
        await tx`INSERT INTO harness.refusal_reads (id, job_id) VALUES (${batch.id}, ${job!.id})`;
        taken.push(batch.id);
        left -= 1;
        open[maker] += 1;
      }
      const reads = await tx<RefusalRead[]>`
        SELECT r.id, r.model, coalesce(r.answers, '[]'::jsonb) AS answers,
               CASE WHEN r.answers IS NOT NULL THEN 'answered' WHEN j.status IN ('queued', 'running') THEN 'waiting' ELSE 'lost' END AS state
        FROM harness.refusal_reads r LEFT JOIN harness.jobs j ON j.id = r.job_id WHERE r.id = ANY(${body.take})`;
      // What players typed is not kept in the old jobs either. A batch that still waits keeps its row, or nobody would find its job again.
      await tx`
        WITH old AS (
          DELETE FROM harness.refusal_reads r WHERE asked_at < now() - make_interval(days => ${KEEP_DAYS})
            AND NOT EXISTS (SELECT 1 FROM harness.jobs j WHERE j.id = r.job_id AND j.status IN ('queued', 'running')) RETURNING job_id)
        UPDATE harness.jobs j SET input = '{"items": []}'::jsonb FROM old WHERE j.id = old.job_id AND j.status NOT IN ('queued', 'running')`;
      const rooms = { claude: roomOf('claude'), gpt: roomOf('gpt') };
      // `room`: for a program that knows only one. It hands in the second readings first and stops at the first refusal, so it hears of Claude's room while there is any.
      return { on: rules!.on, room: rooms.claude || rooms.gpt, rooms, taken, reads: reads.map((r) => ({ ...r })) };
    };
    return outer ? work(outer) : sql.begin((t: TransactionSql) => work(t as unknown as typeof sql));
  },
};
