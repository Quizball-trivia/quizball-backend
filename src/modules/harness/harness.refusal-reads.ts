import { z } from 'zod';
import { sql, type TransactionSql } from '../../db/index.js';

// Refused answers read by two AI readers who never see our football database (job kind refusal_read). The computer that
// holds the football database hands in batches and takes the answers back; it alone decides what they mean. HQ only runs
// the readers, on the accounts its other agents use.

const AGENT = { first: 'refusal-reader-codex', second: 'refusal-reader-claude' } as const;
/** Below the work that fills games. */
const PRIORITY = 7;
/** Batches that may wait or run at once: the readers share their accounts with every other agent. */
const OPEN_AT_ONCE = 24;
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

export const refusalReads = {
  /** Takes new batches as far as there is room, and gives back what was read. The same batch twice is one. */
  async exchange(body: RefusalReadsBody): Promise<{ on: boolean; room: number; taken: string[]; reads: RefusalRead[] }> {
    return sql.begin(async (t: TransactionSql) => {
      const tx = t as unknown as typeof sql;
      await tx`SELECT pg_advisory_xact_lock(hashtext('harness_refusal_reads'))`;
      const [rules] = await tx<Array<{ on: boolean; perDay: number }>>`
        SELECT coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = 'refusals.on'), false) AS on,
               coalesce((SELECT (value #>> '{}')::int FROM harness.policies WHERE key = 'refusals.per_day'), 0) AS "perDay"`;
      const [used] = await tx<Array<{ day: number; open: number }>>`
        SELECT count(*) FILTER (WHERE r.asked_at > now() - interval '24 hours')::int AS day, count(*) FILTER (WHERE r.answers IS NULL AND j.status IN ('queued', 'running'))::int AS open
        FROM harness.refusal_reads r LEFT JOIN harness.jobs j ON j.id = r.job_id`;
      let room = rules!.on ? Math.max(0, Math.min(rules!.perDay - used!.day, OPEN_AT_ONCE - used!.open)) : 0;
      const known = new Set((await tx<Array<{ id: string }>>`SELECT id FROM harness.refusal_reads WHERE id = ANY(${body.ask.map((b) => b.id)})`).map((r) => r.id));
      const taken: string[] = [];
      for (const batch of body.ask) {
        if (known.has(batch.id)) { taken.push(batch.id); continue; }
        if (room <= 0) break;
        const [job] = await tx<Array<{ id: string }>>`
          INSERT INTO harness.jobs (kind, agent_slug, priority, max_attempts, input)
          VALUES ('refusal_read', ${AGENT[batch.reader]}, ${PRIORITY}, 2, ${tx.json({ items: batch.questions, avoid: batch.avoid } as never)}) RETURNING id`;
        await tx`INSERT INTO harness.refusal_reads (id, job_id) VALUES (${batch.id}, ${job!.id})`;
        taken.push(batch.id);
        room -= 1;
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
      return { on: rules!.on, room, taken, reads: reads.map((r) => ({ ...r })) };
    });
  },
};
