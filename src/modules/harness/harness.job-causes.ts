import { z } from 'zod';
import { sql, type TransactionSql } from '../../db/index.js';

// A job of the data server broke, was tried again three times and gave up: one AI (job kind job_cause) reads the end of its
// log and says in plain words what broke and how to mend it. The data server hands the log in, already without secrets (it is
// cleaned once more before it is stored), and shows the answer as the job's own words in HQ. Nothing is changed by it.

const AGENT = 'job-doctor';
/** Before the work that fills games: a broken job may be what keeps them from being filled. */
const PRIORITY = 3;
const KEEP_DAYS = 14;
/** One job that breaks again and again does not take the day's reads from the others. */
const PER_UNIT = 2;

const id = z.string().regex(/^[a-f0-9]{16,40}$/);
const caseSchema = z.object({
  /** The failed run. */
  id,
  unit: z.string().regex(/^[a-z0-9][a-z0-9-]{1,79}$/),
  /** What the job is for, and how it ended, in our own words. */
  about: z.string().trim().max(300).default(''),
  ended: z.string().trim().max(300).default(''),
  log: z.string().trim().min(1).max(14_000),
}).strict();
export const jobCausesBodySchema = z.object({ ask: z.array(caseSchema).max(5).default([]), take: z.array(id).max(60).default([]) }).strict();
export type JobCausesBody = z.infer<typeof jobCausesBodySchema>;

/** lost: nobody will answer any more. unknown: never handed in, or thrown away since. */
export interface JobCause { id: string; state: 'waiting' | 'answered' | 'lost'; cause: string | null; mend: string | null }

export const jobCauses = {
  /** Takes new logs as far as the day allows, and gives back what was said. The same run twice is one. */
  async exchange(body: JobCausesBody, outer?: typeof sql): Promise<{ on: boolean; taken: string[]; causes: JobCause[] }> {
    const work = async (tx: typeof sql) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('harness_job_causes'))`;
      const [rules] = await tx<Array<{ on: boolean; perDay: number; used: number }>>`
        SELECT coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = 'causes.on'), false) AS on,
               coalesce((SELECT (value #>> '{}')::int FROM harness.policies WHERE key = 'causes.per_day'), 0) AS "perDay",
               (SELECT count(*)::int FROM harness.job_causes WHERE asked_at > now() - interval '24 hours') AS used`;
      const known = new Set((await tx<Array<{ id: string }>>`SELECT id FROM harness.job_causes WHERE id = ANY(${body.ask.map((c) => c.id)})`).map((r) => r.id));
      let left = rules!.on ? Math.max(0, rules!.perDay - rules!.used) : 0;
      const taken: string[] = [];
      for (const one of body.ask) {
        if (known.has(one.id)) { taken.push(one.id); continue; }
        if (left <= 0) continue;
        const [{ read }] = await tx<[{ read: number }]>`SELECT count(*)::int AS read FROM harness.job_causes WHERE unit = ${one.unit} AND asked_at > now() - interval '24 hours'`;
        if (read >= PER_UNIT) continue;
        const [job] = await tx<Array<{ id: string }>>`
          INSERT INTO harness.jobs (kind, agent_slug, priority, max_attempts, input)
          VALUES ('job_cause', ${AGENT}, ${PRIORITY}, 2, jsonb_build_object('unit', ${one.unit}::text, 'about', harness.job_clean(${one.about}),
            'ended', harness.job_clean(${one.ended}), 'log', harness.job_clean(${one.log}))) RETURNING id`;
        await tx`INSERT INTO harness.job_causes (id, unit, job_id) VALUES (${one.id}, ${one.unit}, ${job!.id})`;
        known.add(one.id);
        taken.push(one.id);
        left -= 1;
      }
      const causes = await tx<JobCause[]>`
        SELECT c.id, c.cause, c.mend, CASE WHEN c.answered_at IS NOT NULL THEN 'answered' WHEN j.status IN ('queued', 'running') THEN 'waiting' ELSE 'lost' END AS state
          FROM harness.job_causes c LEFT JOIN harness.jobs j ON j.id = c.job_id WHERE c.id = ANY(${body.take})`;
      return { on: rules!.on, taken, causes: causes.map((c) => ({ ...c })) };
    };
    return outer ? work(outer) : sql.begin((t: TransactionSql) => work(t as unknown as typeof sql));
  },
  /** Run by the hourly round, so that it happens even when the data server sends nothing. A log is not kept in the old jobs either. */
  async forgetOld(db: typeof sql = sql): Promise<void> {
    await db`
      WITH old AS (
        DELETE FROM harness.job_causes c WHERE asked_at < now() - make_interval(days => ${KEEP_DAYS})
          AND NOT EXISTS (SELECT 1 FROM harness.jobs j WHERE j.id = c.job_id AND j.status IN ('queued', 'running')) RETURNING job_id)
      UPDATE harness.jobs j SET input = '{"log": ""}'::jsonb FROM old WHERE j.id = old.job_id AND j.status NOT IN ('queued', 'running')`;
  },
};
