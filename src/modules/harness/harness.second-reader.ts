import { sql } from '../../db/index.js';

// The second reader of translations (translation-read.ts in the agents repository; policy classic.second_reader.on). A
// question whose corrected translation waits for an account of the other AI maker is counted here, so that a wait is
// seen; one refused twice is set aside, and a person may still use it.

/** The code of the first issue of a question set aside (SET_ASIDE in the agents' state.ts). */
export const SET_ASIDE = 'second-reader';
/** The code of a question set aside after hitting the 48-hour wait deadline (never bypassable via Use it). */
export const SET_ASIDE_TIMEOUT = 'second-reader-timeout';
const RED_AFTER_MS = 48 * 3_600_000;
const SHOWN = 30;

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

export const secondReaderRepo = {
  /** Whether classic.second_reader.on is switched on in the database (default OFF). */
  async isOn(db: typeof sql = sql): Promise<boolean> {
    const [row] = await db<Array<{ on: boolean }>>`SELECT coalesce(value = 'true'::jsonb, false) AS on FROM harness.policies WHERE key = 'classic.second_reader.on'`;
    return row?.on === true;
  },

  /** The agents note `waiting_since` on the job when no account of the other maker was free. Rounds of the daily games and daily questions count too, without a category. */
  waiting: () => sql<WaitingRow[]>`
    SELECT i.category_id, count(*)::int AS n, min((j.result ->> 'waiting_since')::timestamptz) AS since
      FROM harness.jobs j LEFT JOIN harness.items i ON i.id = j.item_id AND i.version = j.item_version
     WHERE (j.kind IN ('round_check', 'round_locale_check', 'types_read') OR (j.kind = 'locale_check' AND i.id IS NOT NULL))
       AND j.status IN ('queued', 'running') AND j.result ? 'waiting_since' GROUP BY 1`,

  /**
   * Why the switch may not be turned on, for the person who presses it; null: nothing is in the way. Both agents whose
   * corrections are read need a model and an account of each maker, or corrected texts would wait for ever. An account at
   * its limit counts, one without a login does not: neither one HQ knows of, nor one the worker at work has none for.
   */
  async notReady(): Promise<string | null> {
    const seats = await sql<Array<{ agent: string; maker: string; model: boolean; accounts: string[] }>>`
      SELECT coalesce(a.name, s.slug) AS agent, CASE m.maker WHEN 'codex' THEN 'GPT' ELSE 'Claude' END AS maker,
             coalesce(a.status = 'active' AND (a.provider = m.maker OR (a.alt_provider = m.maker AND a.alt_model IS NOT NULL)), false) AS model,
             ARRAY(SELECT c.id FROM harness.accounts c WHERE c.provider = m.maker AND c.status = 'active' AND c.state <> 'auth'
                      AND (c.id = a.primary_account OR c.id = ANY (a.fallback_accounts))) AS accounts
        FROM unnest(ARRAY['locale-checker', 'fact-checker']) AS s(slug) CROSS JOIN unnest(ARRAY['claude', 'codex']) AS m(maker)
        LEFT JOIN harness.agents a ON a.slug = s.slug ORDER BY 1, 2`;
    const lacks = seats.filter((x) => !x.model || !x.accounts.length).map((x) => `The ${x.agent} has no ${x.model ? 'account' : 'model'} of ${x.maker}.`);
    if (lacks.length) return `${lacks.join(' ')} A corrected text would wait for ever. Give it one first.`;
    // The worker that started last and every one that ran something just now. Each says at its start whether it knows the
    // second reader; one that did not say it would let a corrected text through unread.
    const workers = await sql<Array<{ worker: string | null; knows: boolean; accounts: unknown }>>`
      WITH started AS (SELECT split_part(message, ' ', 2) AS worker, data, created_at FROM harness.events WHERE type = 'worker' AND message LIKE 'worker % started'),
           busy AS (SELECT worker FROM harness.runs WHERE started_at > now() - interval '20 minutes'
                    UNION (SELECT worker FROM started ORDER BY created_at DESC LIMIT 1))
      SELECT b.worker, coalesce(s.data -> 'second_reader' = 'true', false) AS knows, s.data -> 'accounts' AS accounts
        FROM busy b LEFT JOIN LATERAL (SELECT data FROM started WHERE worker = b.worker ORDER BY created_at DESC LIMIT 1) s ON true ORDER BY 1`;
    if (!workers.length || workers.some((w) => !w.knows)) {
      return 'An older worker of the agents is still running, and it would let corrected translations through unread. Restart the agents on the new version, then try again in 20 minutes.';
    }
    const locked = workers.flatMap((w) => {
      const own = new Set(Array.isArray(w.accounts) ? w.accounts : []);
      return seats.filter((x) => !x.accounts.some((id) => own.has(id))).map((x) => `The worker ${w.worker} has no login for an account of ${x.maker} that the ${x.agent} may use.`);
    });
    return locked.length ? `${locked.join(' ')} A corrected text would wait for ever. Give it the login and restart the agents, then try again in 20 minutes.` : null;
  },

  setAside: () => sql<Array<{ id: string; category_id: string | null; difficulty: string; payload: unknown; last_issues: unknown; version: number; updated_at: Date; total: number }>>`
    SELECT id, category_id, difficulty, payload, last_issues, version, updated_at, count(*) OVER ()::int AS total
      FROM harness.items WHERE stage = 'rejected' AND last_issues -> 0 ->> 'code' = ${SET_ASIDE} AND updated_at > now() - interval '30 days'
     ORDER BY updated_at DESC LIMIT ${SHOWN}`,

  /** Items, rounds and daily drafts set aside after hitting the 48h / 36h second-reader wait deadline in the last 30 days. */
  async timedOut(): Promise<number> {
    const [row] = await sql<Array<{ n: number }>>`
      SELECT (
        (SELECT count(*)::int FROM harness.items WHERE stage = 'rejected' AND last_issues -> 0 ->> 'code' = ${SET_ASIDE_TIMEOUT} AND updated_at > now() - interval '30 days')
        + (SELECT count(*)::int FROM harness.day_rounds WHERE status = 'dropped' AND note LIKE '%waited 48 hours for a second reader%' AND updated_at > now() - interval '30 days')
        + (SELECT count(*)::int FROM harness.type_drafts WHERE state = 'dropped' AND said -> 'second_reader_timeout' = 'true'::jsonb AND updated_at > now() - interval '30 days')
      )::int AS n`;
    return row?.n ?? 0;
  },
};

/** Pure: every language somebody objected to: a person reads each of them before "Use it", which publishes them all. */
export const refusedLanguages = (issues: unknown): string[] =>
  [...new Set((Array.isArray(issues) ? issues : []).map((i: { field?: unknown } | null) => String(i?.field ?? '')).filter((f) => /^[a-z]{2}$/.test(f)))];

/** Pure: whether a person may put this one into the game after all: only the second reader's word stands against it. */
export const isSetAside = (stage: string, issues: unknown): boolean =>
  stage === 'rejected' && Array.isArray(issues) && (issues[0] as { code?: unknown } | undefined)?.code === SET_ASIDE;
