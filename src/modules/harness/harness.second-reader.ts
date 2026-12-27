import { sql } from '../../db/index.js';

// The second reader of translations (translation-read.ts in the agents repository; policy classic.second_reader.on). A
// question whose corrected translation waits for an account of the other AI maker is counted here, so that a wait is
// seen; one refused twice is set aside, and a person may still use it.

/** The code of the first issue of a question set aside (SET_ASIDE in the agents' state.ts). */
export const SET_ASIDE = 'second-reader';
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
  /** The agents note `waiting_since` on the job when no account of the other maker was free. Rounds of the daily games count too, without a category. */
  waiting: () => sql<WaitingRow[]>`
    SELECT i.category_id, count(*)::int AS n, min((j.result ->> 'waiting_since')::timestamptz) AS since
      FROM harness.jobs j LEFT JOIN harness.items i ON i.id = j.item_id AND i.version = j.item_version
     WHERE (j.kind IN ('round_check', 'round_locale_check') OR (j.kind = 'locale_check' AND i.id IS NOT NULL))
       AND j.status IN ('queued', 'running') AND j.result ? 'waiting_since' GROUP BY 1`,

  /** The two AI makers the Locale Checker may run on: with one alone every corrected translation would wait for ever. */
  async bothMakers(): Promise<boolean> {
    const [a] = await sql<Array<{ both: boolean }>>`SELECT alt_provider IS NOT NULL AND alt_provider <> provider AND alt_model IS NOT NULL AS both FROM harness.agents WHERE slug = 'locale-checker' AND status = 'active'`;
    return a?.both === true;
  },

  setAside: () => sql<Array<{ id: string; category_id: string | null; difficulty: string; payload: unknown; last_issues: unknown; version: number; updated_at: Date; total: number }>>`
    SELECT id, category_id, difficulty, payload, last_issues, version, updated_at, count(*) OVER ()::int AS total
      FROM harness.items WHERE stage = 'rejected' AND last_issues -> 0 ->> 'code' = ${SET_ASIDE} AND updated_at > now() - interval '30 days'
     ORDER BY updated_at DESC LIMIT ${SHOWN}`,
};

/** Pure: every language somebody objected to: a person reads each of them before "Use it", which publishes them all. */
export const refusedLanguages = (issues: unknown): string[] =>
  [...new Set((Array.isArray(issues) ? issues : []).map((i: { field?: unknown } | null) => String(i?.field ?? '')).filter((f) => /^[a-z]{2}$/.test(f)))];

/** Pure: whether a person may put this one into the game after all: only the second reader's word stands against it. */
export const isSetAside = (stage: string, issues: unknown): boolean =>
  stage === 'rejected' && Array.isArray(issues) && (issues[0] as { code?: unknown } | undefined)?.code === SET_ASIDE;
