import type { Sql } from 'postgres';
import { logger } from '../../core/logger.js';
import { startSweepInterval } from '../../core/sweep-interval.js';
import type { CheckPool } from './sky-shot.judge.js';
import type { Matcher } from './sky-shot.match.js';
import { CHECK_LIFE_MS, type SkyShotPrompt, type Verdict } from './sky-shot.rules.js';

/**
 * The background check of Longshot answers. Its web searches take 10 to 25 seconds, so nobody waits for them: the answer is
 * put in a table and the player plays on. Any server takes it from there, looks it up once for everybody who typed it,
 * and gives the verdict to every run that waits. A server that stops in the middle leaves the row, and another one goes
 * on; a verdict that is stored already is only handed out.
 */
export interface Lookup { questionId: string; key: string; typed: string; day: string; runId: string; ranked: boolean }
interface Row { question_id: string; key: string; typed: string; day: string; ranked: boolean; tries: number; born: string; age_ms: number }

/** Looked up at once, over all servers. The checker takes 8 in all, and players waiting for its memory come first. */
const AT_ONCE = 4;
/** Longer than a check can take: past it the server that had it is gone. */
const LEASE = '75 seconds';
const TRIES = 3;
const RETRY_S = 5;
/** Then the answer stays unsettled for these runs (the hourly learner still looks at it). */
const GIVE_UP_MS = 5 * 60_000;
/** An answer is taken up the moment it is typed; the sweep is for retries and for what another server left. */
const SWEEP_MS = 5_000;

export interface LookupDeps {
  sql: Sql;
  /** The question as the day holds it; null when the day or the question is gone. */
  question: (day: string, questionId: string) => Promise<{ prompt: SkyShotPrompt; matcher: Matcher } | null>;
  /** Null: not now. */
  settle: (prompt: SkyShotPrompt, matcher: Matcher, typed: string, pool: CheckPool) => Promise<{ verdict: Verdict | null } | null>;
  /** Gives one run its verdict; 'held' while another answer of the same kick is being judged. */
  give: (runId: string, questionId: string, key: string, verdict: Verdict | null) => Promise<'done' | 'held'>;
}

export function createLookups(deps: LookupDeps) {
  const { sql } = deps;
  let running = 0;

  /** The next answer to look up; none while enough are running. One claim at a time, so that the count is right. */
  const claim = () => sql.begin(async (transaction) => {
    const tx = transaction as unknown as Sql;
    await tx`SELECT pg_advisory_xact_lock(hashtext('sky-shot-lookups'))`;
    const [row] = await tx<Row[]>`
      UPDATE sky_shot_lookups l SET busy_until = now() + ${LEASE}::interval, tries = l.tries + 1
      WHERE (l.question_id, l.key) IN (
        SELECT question_id, key FROM sky_shot_lookups
        WHERE due_at <= now() AND (busy_until IS NULL OR busy_until <= now())
          AND (SELECT count(*) FROM sky_shot_lookups b WHERE b.busy_until > now()) < ${AT_ONCE}
        ORDER BY ranked DESC, created_at LIMIT 1)
      RETURNING l.question_id, l.key, l.typed, l.day::text AS day, l.ranked, l.tries, l.created_at::text AS born, (extract(epoch FROM now() - l.created_at) * 1000)::float8 AS age_ms`;
    return row ?? null;
  }) as Promise<Row | null>;

  /** The row while it is still this server's: every claim counts a try, so one taken over after its lease no longer matches. */
  const mine = (row: Row) => sql`question_id = ${row.question_id} AND key = ${row.key} AND tries = ${row.tries} AND created_at = ${row.born}::text::timestamptz`;
  const free = (row: Row, seconds: number) => sql`
    UPDATE sky_shot_lookups SET busy_until = NULL, due_at = now() + make_interval(secs => ${seconds}) WHERE ${mine(row)}`;

  /** Every waiting run gets the verdict, then the row goes; a run that came meanwhile (the row changed) gets it too, without the others hearing it again. */
  async function handOut(row: Row, verdict: Verdict | null): Promise<void> {
    const held = new Set<string>();
    let told = 0;
    for (;;) {
      const [now] = await sql<Array<{ runs: string[] }>>`SELECT runs FROM sky_shot_lookups WHERE ${mine(row)}`;
      if (!now) return;
      // Only `add` writes to a row somebody has, and it appends.
      for (const run of new Set(now.runs.slice(told))) {
        if ((await deps.give(run, row.question_id, row.key, verdict)) === 'held') held.add(run);
        else held.delete(run);
      }
      told = now.runs.length;
      const written = held.size === 0
        ? await sql`DELETE FROM sky_shot_lookups WHERE ${mine(row)} AND runs = ${now.runs}::uuid[]`
        : await sql`
          UPDATE sky_shot_lookups SET runs = ${[...held]}::uuid[], busy_until = NULL, due_at = now() + interval '1 second'
          WHERE ${mine(row)} AND runs = ${now.runs}::uuid[]`;
      if (written.count > 0) return;
    }
  }

  async function work(row: Row): Promise<void> {
    const asked = await deps.question(row.day, row.question_id);
    // Nothing to look it up against any more: no run waits for it either (a corrected day starts its runs again).
    if (!asked) return handOut(row, null);
    const out = await deps.settle(asked.prompt, asked.matcher, row.typed, row.ranked ? 'ranked' : 'practice');
    if (!out && row.tries < TRIES && row.age_ms < GIVE_UP_MS) {
      await free(row, RETRY_S * row.tries);
      return;
    }
    await handOut(row, out?.verdict ?? null);
  }

  /** Takes what is due until nothing is, or enough runs elsewhere. */
  async function run(): Promise<void> {
    if (running >= AT_ONCE) return;
    running += 1;
    try {
      for (let row = await claim(); row; row = await claim()) {
        try {
          await work(row);
        } catch (error) {
          logger.warn({ err: error, question: row.question_id }, 'Sky Shot background check failed');
          // The verdict may be there already and only did not reach every run: never handed out as "nobody knows". Past
          // the life of a check the runs say so themselves.
          if (row.age_ms < CHECK_LIFE_MS) await free(row, RETRY_S * Math.min(row.tries, 6));
          else await sql`DELETE FROM sky_shot_lookups WHERE ${mine(row)}`;
        }
      }
    } finally { running -= 1; }
  }
  const wake = () => void run().catch((error: unknown) => logger.warn({ err: error }, 'Sky Shot background checks failed'));

  return {
    run,
    /** Puts an answer in line and starts on it. A run that is there already is written again: a server handing out right now sees that the row changed. */
    async add(l: Lookup): Promise<void> {
      await sql`
        INSERT INTO sky_shot_lookups AS q (question_id, key, typed, day, ranked, runs)
        VALUES (${l.questionId}, ${l.key}, ${l.typed}, ${l.day}, ${l.ranked}, ARRAY[${l.runId}]::uuid[])
        ON CONFLICT (question_id, key) DO UPDATE SET ranked = q.ranked OR EXCLUDED.ranked, runs = q.runs || EXCLUDED.runs`;
      wake();
    },
    start: () => startSweepInterval(wake, SWEEP_MS),
  };
}
