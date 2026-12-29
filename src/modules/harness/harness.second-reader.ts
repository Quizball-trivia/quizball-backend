import { sql } from '../../db/index.js';

// The second reader of translations (translation-read.ts in the agents repository; policy classic.second_reader.on).
// Protects Classic/Kick Off (Flow 1 & 2) and Play-page day games (Football Clues, What Minute?). Último is off the
// Play page; Daily Challenges are left out of this first version.

/** The code of the first issue of a question set aside (SET_ASIDE in the agents' state.ts). */
export const SET_ASIDE = 'second-reader';
/** The code of a question set aside after hitting the 48-hour wait deadline (never bypassable via Use it). */
export const SET_ASIDE_TIMEOUT = 'second-reader-timeout';
const RED_AFTER_MS = 48 * 3_600_000;
const SHOWN = 30;
/** Jobs that must not be running when switching classic.second_reader.on to true (single-worker activation fence). */
const PROTECTED_KINDS = ['localize', 'locale_check', 'round_check', 'round_localize', 'round_locale_check'] as const;

export interface WaitingRow { category_id: string | null; n: number; since: Date }
interface Stock { category_id: string; views_30d: unknown; pool: unknown }

/** Pure: how many wait, since when, and whether that is bad: two days, or a category that lives on less than 30 days of questions. */
export function waitingState(rows: readonly WaitingRow[], stock: readonly Stock[], cap: number, now: number) {
  const since = rows.length ? new Date(Math.min(...rows.map((r) => r.since.getTime()))) : null;
  // A question is shown `cap` times in 30 days at most, so the views of 30 days say how many questions those days need.
  const thin = new Set(stock.filter((s) => Number(s.pool) < Math.ceil(Number(s.views_30d) / cap)).map((s) => s.category_id));
  const short = rows.flatMap((r) => (r.category_id && thin.has(r.category_id) ? [r.category_id] : []));
  const late = !!since && now - since.getTime() >= RED_AFTER_MS;
  return { waiting: rows.reduce((n, r) => n + r.n, 0), since, late, short, red: late || short.length > 0 };
}

type Db = typeof sql;

async function checkReady(db: Db): Promise<string | null> {
  const seats = await db<Array<{ agent: string; maker: string; model: boolean; accounts: string[] }>>`
    SELECT coalesce(a.name, s.slug) AS agent, CASE m.maker WHEN 'codex' THEN 'GPT' ELSE 'Claude' END AS maker,
           coalesce(a.status = 'active' AND (a.provider = m.maker OR (a.alt_provider = m.maker AND a.alt_model IS NOT NULL)), false) AS model,
           ARRAY(SELECT c.id FROM harness.accounts c WHERE c.provider = m.maker AND c.status = 'active' AND c.state <> 'auth'
                    AND (c.id = a.primary_account OR c.id = ANY (a.fallback_accounts))) AS accounts
      FROM unnest(ARRAY['locale-checker', 'fact-checker']) AS s(slug) CROSS JOIN unnest(ARRAY['claude', 'codex']) AS m(maker)
      LEFT JOIN harness.agents a ON a.slug = s.slug ORDER BY 1, 2`;
  const lacks = seats.filter((x) => !x.model || !x.accounts.length).map((x) => `The ${x.agent} has no ${x.model ? 'account' : 'model'} of ${x.maker}.`);
  if (lacks.length) return `${lacks.join(' ')} A corrected text would wait for ever. Give it one first.`;
  const workers = await db<Array<{ worker: string | null; knows: boolean; accounts: unknown }>>`
    WITH started AS (SELECT split_part(message, ' ', 2) AS worker, data, created_at FROM harness.events WHERE type = 'worker' AND message LIKE 'worker % started'),
         busy AS (SELECT worker FROM harness.runs WHERE started_at > now() - interval '20 minutes'
                  UNION (SELECT worker FROM started ORDER BY created_at DESC LIMIT 1))
    SELECT b.worker, coalesce(s.data -> 'second_reader' = 'true', false) AS knows, s.data -> 'accounts' AS accounts
      FROM busy b LEFT JOIN LATERAL (SELECT data FROM started WHERE worker = b.worker ORDER BY created_at DESC LIMIT 1) s ON true ORDER BY 1`;
  if (!workers.length || workers.some((w) => !w.knows)) {
    return 'An older worker of the agents is still running, and it would let corrected translations through unread. Stop the old worker, start the new version, then try again.';
  }
  const locked = workers.flatMap((w) => {
    const own = new Set(Array.isArray(w.accounts) ? w.accounts : []);
    return seats.filter((x) => !x.accounts.some((id) => own.has(id))).map((x) => `The worker ${w.worker} has no login for an account of ${x.maker} that the ${x.agent} may use.`);
  });
  return locked.length ? `${locked.join(' ')} A corrected text would wait for ever. Give it the login and restart the worker, then try again.` : null;
}

export const secondReaderRepo = {
  /** Whether classic.second_reader.on is switched on in the database (default OFF). */
  async isOn(db: Db = sql): Promise<boolean> {
    const [row] = await db<Array<{ on: boolean }>>`SELECT coalesce(value = 'true'::jsonb, false) AS on FROM harness.policies WHERE key = 'classic.second_reader.on'`;
    return row?.on === true;
  },

  /** The agents note `waiting_since` on the job when no account of the other maker was free. Rounds of Play-page day games count too. */
  waiting: () => sql<WaitingRow[]>`
    SELECT i.category_id, count(*)::int AS n, min((j.result ->> 'waiting_since')::timestamptz) AS since
      FROM harness.jobs j LEFT JOIN harness.items i ON i.id = j.item_id AND i.version = j.item_version
     WHERE (j.kind IN ('round_check', 'round_locale_check') OR (j.kind = 'locale_check' AND i.id IS NOT NULL))
       AND j.status IN ('queued', 'running') AND j.result ? 'waiting_since' GROUP BY 1`,

  notReady: () => checkReady(sql),

  /**
   * Atomically verifies readiness and enables `classic.second_reader.on` under the `harness.claim_job` advisory lock so
   * no job can be claimed under OFF while activation runs, and refuses while any protected job is currently running.
   * Returns `null` on success, or the refusal reason string.
   */
  async enable(): Promise<string | null> {
    return sql.begin(async (t) => {
      const tx = t as unknown as Db;
      await tx`SELECT pg_advisory_xact_lock(hashtext('harness.claim_job'))`;
      const why = await checkReady(tx);
      if (why) return why;
      const [busy] = await tx<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM harness.jobs WHERE status = 'running' AND kind = ANY(${[...PROTECTED_KINDS]}::text[])`;
      if ((busy?.n ?? 0) > 0) {
        return `Cannot switch on while ${busy!.n} translation or checking job${busy!.n === 1 ? ' is' : 's are'} still running. Wait a moment for ${busy!.n === 1 ? 'it' : 'them'} to finish and try again.`;
      }
      await tx`UPDATE harness.policies SET value = 'true'::jsonb, updated_at = now() WHERE key = 'classic.second_reader.on'`;
      return null;
    }) as Promise<string | null>;
  },

  setAside: () => sql<Array<{ id: string; category_id: string | null; difficulty: string; payload: unknown; last_issues: unknown; version: number; updated_at: Date; total: number }>>`
    SELECT id, category_id, difficulty, payload, last_issues, version, updated_at, count(*) OVER ()::int AS total
      FROM harness.items WHERE stage = 'rejected' AND last_issues -> 0 ->> 'code' = ${SET_ASIDE} AND updated_at > now() - interval '30 days'
     ORDER BY updated_at DESC LIMIT ${SHOWN}`,

  /** Classic items and Play-page day rounds (including stored-day translations) set aside after hitting the 48-hour wait deadline in the last 30 days. */
  async timedOut(): Promise<number> {
    const [row] = await sql<Array<{ n: number }>>`
      SELECT (
        (SELECT count(*)::int FROM harness.items WHERE stage = 'rejected' AND last_issues -> 0 ->> 'code' = ${SET_ASIDE_TIMEOUT} AND updated_at > now() - interval '30 days')
        + (SELECT count(*)::int FROM harness.day_rounds WHERE status = 'dropped' AND note LIKE '%waited 48 hours for a second reader%' AND updated_at > now() - interval '30 days')
        + (SELECT count(*)::int FROM harness.jobs WHERE kind = 'round_locale_check' AND status = 'failed' AND input ->> 'stored' = 'true' AND error LIKE '%waited 48 hours for a second reader%' AND finished_at > now() - interval '30 days')
      )::int AS n`;
    return row?.n ?? 0;
  },

  /**
   * Server-side 48-hour hard-deadline sweep (Point 8 + BEFORE-ON 3): settles queued second-reader jobs past 48 hours
   * even when the worker is paused or no account can claim them, including stored-day translations (without dropping
   * the already-used round). Runs only while `classic.second_reader.on` is true.
   */
  async sweepTimeouts(): Promise<{ items: number; rounds: number; stored: number }> {
    return sql.begin(async (t) => {
      const tx = t as unknown as Db;
      if (!(await secondReaderRepo.isOn(tx))) return { items: 0, rounds: 0, stored: 0 };
      const why = 'waited 48 hours for a second reader of the other AI maker';
      // Classic items waiting > 48h in queued locale_check.
      const stuckItems = await tx<Array<{ job_id: string; item_id: string; item_version: number }>>`
        SELECT j.id AS job_id, j.item_id, j.item_version
          FROM harness.jobs j
          JOIN harness.items i ON i.id = j.item_id AND i.version = j.item_version AND i.stage = 'localized'
         WHERE j.kind = 'locale_check' AND j.status = 'queued'
           AND j.result ? 'waiting_since'
           AND (j.result ->> 'waiting_since')::timestamptz <= now() - interval '48 hours'
         FOR UPDATE OF j, i SKIP LOCKED`;
      let items = 0;
      for (const s of stuckItems) {
        await tx`UPDATE harness.jobs SET status = 'cancelled', finished_at = now(), error = ${why} WHERE id = ${s.job_id} AND status = 'queued'`;
        const moved = await tx`SELECT id FROM harness.transition(${s.item_id}, 'localized', ${s.item_version}, 'rejected',
          ${tx.json({ last_issues: [{ code: SET_ASIDE_TIMEOUT, field: 'translation', problem: why }] } as never)}, '[]'::jsonb)`;
        if (moved.length === 1) items += 1;
      }
      // Play-page day rounds waiting > 48h in queued round_check / round_locale_check.
      const stuckRounds = await tx<Array<{ job_id: string; round_id: string; kind: string }>>`
        SELECT j.id AS job_id, j.day_round_id AS round_id, j.kind
          FROM harness.jobs j
          JOIN harness.day_rounds d ON d.id = j.day_round_id
         WHERE j.kind IN ('round_check', 'round_locale_check') AND j.status = 'queued'
           AND d.status = CASE j.kind WHEN 'round_check' THEN 'written' ELSE 'localized' END
           AND j.result ? 'waiting_since'
           AND (j.result ->> 'waiting_since')::timestamptz <= now() - interval '48 hours'
         FOR UPDATE OF j, d SKIP LOCKED`;
      let rounds = 0;
      for (const r of stuckRounds) {
        await tx`UPDATE harness.jobs SET status = 'cancelled', finished_at = now(), error = ${why} WHERE id = ${r.job_id} AND status = 'queued'`;
        const dropped = await tx`UPDATE harness.day_rounds SET status = 'dropped', note = ${`dropped: ${why}`}, updated_at = now()
          WHERE id = ${r.round_id} AND status = ${r.kind === 'round_check' ? 'written' : 'localized'} RETURNING id`;
        if (dropped.length === 1) rounds += 1;
      }
      // Stored-day translations waiting > 48h on an already-used round: fail the job without dropping the round.
      const stuckStored = await tx<Array<{ job_id: string }>>`
        SELECT j.id AS job_id
          FROM harness.jobs j
          JOIN harness.day_rounds d ON d.id = j.day_round_id
         WHERE j.kind = 'round_locale_check' AND j.status = 'queued'
           AND j.input ->> 'stored' = 'true'
           AND d.status = 'used'
           AND j.result ? 'waiting_since'
           AND (j.result ->> 'waiting_since')::timestamptz <= now() - interval '48 hours'
         FOR UPDATE OF j SKIP LOCKED`;
      let stored = 0;
      for (const s of stuckStored) {
        const failed = await tx`UPDATE harness.jobs SET status = 'failed', finished_at = now(), error = ${why}
          WHERE id = ${s.job_id} AND status = 'queued' RETURNING id`;
        if (failed.length === 1) stored += 1;
      }
      return { items, rounds, stored };
    }) as Promise<{ items: number; rounds: number; stored: number }>;
  },
};

/** Pure: every language somebody objected to: a person reads each of them before "Use it", which publishes them all. */
export const refusedLanguages = (issues: unknown): string[] =>
  [...new Set((Array.isArray(issues) ? issues : []).map((i: { field?: unknown } | null) => String(i?.field ?? '')).filter((f) => /^[a-z]{2}$/.test(f)))];

/** Pure: whether a person may put this one into the game after all: only the second reader's word stands against it. */
export const isSetAside = (stage: string, issues: unknown): boolean =>
  stage === 'rejected' && Array.isArray(issues) && (issues[0] as { code?: unknown } | undefined)?.code === SET_ASIDE;
