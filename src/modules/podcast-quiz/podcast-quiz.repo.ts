import { sql, type TransactionSql } from '../../db/index.js';
import type { PodcastQuizQuestion } from './podcast-quiz.content.js';
import type { SettledAnswer } from './podcast-quiz.rules.js';

export interface QuizRow { slug: string; title: string; questions: PodcastQuizQuestion[] }
export interface RunRow {
  id: string;
  answers: SettledAnswer[];
  correct: number;
  time_ms: number;
  done: boolean;
  /** Since the open question was shown, on the database clock; null when none is open. */
  open_ms: number | null;
}
export interface BoardRow { rank: number; user_id: string; nickname: string | null; avatar_url: string | null; correct: number; time_ms: number }

const exec = (tx?: TransactionSql): typeof sql => (tx ?? sql) as unknown as typeof sql;

const RUN = `id, answers, correct, time_ms, completed_at IS NOT NULL AS done,
  (extract(epoch FROM clock_timestamp() - asked_at) * 1000)::float8 AS open_ms`;

/** Real players only: no guests, bots or seed users, nobody deleted or on the way out. */
const REAL = `u.is_guest = false AND u.is_ai = false AND u.is_seed = false AND u.is_deleted = false AND u.deleted_at IS NULL AND u.pending_deletion_at IS NULL`;

export const podcastQuizRepo = {
  withTx<T>(fn: (tx: TransactionSql) => Promise<T>): Promise<T> {
    return sql.begin((tx) => fn(tx)) as Promise<T>;
  },

  async openQuiz(slug: string, tx?: TransactionSql): Promise<QuizRow | null> {
    const [row] = await exec(tx)<QuizRow[]>`SELECT slug, title, questions FROM podcast_quizzes WHERE slug = ${slug} AND is_open`;
    return row ?? null;
  },

  async run(slug: string, userId: string): Promise<RunRow | null> {
    const [row] = await sql<RunRow[]>`SELECT ${sql.unsafe(RUN)} FROM podcast_quiz_runs WHERE slug = ${slug} AND user_id = ${userId}`;
    return row ?? null;
  },

  async createRun(tx: TransactionSql, slug: string, userId: string): Promise<void> {
    const q = exec(tx);
    await q`INSERT INTO podcast_quiz_runs (slug, user_id) VALUES (${slug}, ${userId}) ON CONFLICT (slug, user_id) DO NOTHING`;
  },

  async lockRun(tx: TransactionSql, slug: string, userId: string): Promise<RunRow | null> {
    const q = exec(tx);
    // Locked first, so the clock is read after any wait.
    await q`SELECT 1 FROM podcast_quiz_runs WHERE slug = ${slug} AND user_id = ${userId} FOR UPDATE`;
    const [row] = await q<RunRow[]>`SELECT ${q.unsafe(RUN)} FROM podcast_quiz_runs WHERE slug = ${slug} AND user_id = ${userId}`;
    return row ?? null;
  },

  async openQuestion(tx: TransactionSql, runId: string): Promise<void> {
    const q = exec(tx);
    await q`UPDATE podcast_quiz_runs SET asked_at = clock_timestamp() WHERE id = ${runId}`;
  },

  async settle(tx: TransactionSql, runId: string, answer: SettledAnswer, last: boolean): Promise<void> {
    const q = exec(tx);
    await q`
      UPDATE podcast_quiz_runs
      SET answers = answers || ${q.json([answer] as never)}, asked_at = NULL,
          correct = correct + ${answer.ok ? 1 : 0}, time_ms = time_ms + ${answer.ms},
          completed_at = CASE WHEN ${last} THEN clock_timestamp() END
      WHERE id = ${runId}
    `;
  },

  async players(slug: string): Promise<number> {
    const [row] = await sql<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM podcast_quiz_runs r JOIN users u ON u.id = r.user_id
      WHERE r.slug = ${slug} AND r.completed_at IS NOT NULL AND ${sql.unsafe(REAL)}
    `;
    return row?.n ?? 0;
  },

  async board(slug: string, limit: number): Promise<BoardRow[]> {
    return sql<BoardRow[]>`
      SELECT row_number() OVER (ORDER BY r.correct DESC, r.time_ms, r.completed_at, r.id)::int AS rank,
             r.user_id, u.nickname, u.avatar_url, r.correct, r.time_ms
      FROM podcast_quiz_runs r JOIN users u ON u.id = r.user_id
      WHERE r.slug = ${slug} AND r.completed_at IS NOT NULL AND ${sql.unsafe(REAL)}
      ORDER BY 1 LIMIT ${limit}
    `;
  },

  /** One finished player's place; null while they are still playing, and for an account the board does not list. */
  async place(slug: string, userId: string): Promise<BoardRow | null> {
    const [row] = await sql<BoardRow[]>`
      SELECT me.user_id, mu.nickname, mu.avatar_url, me.correct, me.time_ms,
             (SELECT count(*) + 1 FROM podcast_quiz_runs r JOIN users u ON u.id = r.user_id
              WHERE r.slug = me.slug AND r.completed_at IS NOT NULL AND ${sql.unsafe(REAL)}
                AND (-r.correct, r.time_ms, r.completed_at, r.id) < (-me.correct, me.time_ms, me.completed_at, me.id))::int AS rank
      FROM podcast_quiz_runs me JOIN users mu ON mu.id = me.user_id
      WHERE me.slug = ${slug} AND me.user_id = ${userId} AND me.completed_at IS NOT NULL
        AND EXISTS (SELECT 1 FROM users u WHERE u.id = me.user_id AND ${sql.unsafe(REAL)})
    `;
    return row ?? null;
  },

  /** How each question went so far, by its place in the quiz. */
  async shares(slug: string): Promise<Array<{ index: number; answered: number; right: number }>> {
    return sql<Array<{ index: number; answered: number; right: number }>>`
      SELECT (x.n - 1)::int AS index, count(*)::int AS answered, (count(*) FILTER (WHERE (x.v->>'ok')::boolean))::int AS right
      FROM podcast_quiz_runs r CROSS JOIN LATERAL jsonb_array_elements(r.answers) WITH ORDINALITY AS x(v, n)
      WHERE r.slug = ${slug}
      GROUP BY x.n
    `;
  },
};
export type PodcastQuizRepo = typeof podcastQuizRepo;
