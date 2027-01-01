import type postgres from 'postgres';
import type { PodcastQuiz, PodcastQuizQuestion } from './podcast-quiz.content.js';

/** What must not change under somebody who is playing: which questions, where, and which place each option has. */
const fixed = (questions: readonly PodcastQuizQuestion[]) => questions.map((q) => `${q.id}:${q.kind}:${'options' in q ? q.options.length : 0}`).join();
const optionMoved = (before: readonly PodcastQuizQuestion[], after: readonly PodcastQuizQuestion[]) => after.some((q, i) => {
  const was = before[i];
  return q.kind === 'choice' && was?.kind === 'choice' && q.options.some((o, place) => was.options.includes(o) && was.options[place] !== o);
});

/**
 * Stores a quiz. Once somebody has played, the same questions must stay in the same places (answers are kept by
 * place): wording, right answers, accepted spellings and clips may still be corrected; questions may not be added, moved
 * or removed, nor options moved.
 * `open` left out keeps the quiz as it is (a new one starts closed).
 */
export async function storePodcastQuiz(sql: postgres.Sql, quiz: PodcastQuiz, open: boolean | undefined): Promise<{ runs: number; open: boolean }> {
  return sql.begin(async (transaction) => {
    const tx = transaction as unknown as postgres.Sql;
    await tx`SET LOCAL statement_timeout = '15s'`;
    // One load at a time, a quiz's first one included: until it exists there is no row to lock.
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`podcast-quiz:${quiz.slug}`}))`;
    // Runs take a share lock on this row when they start, so none can start while the check below holds.
    const [stored] = await tx<Array<{ questions: PodcastQuizQuestion[] }>>`SELECT questions FROM podcast_quizzes WHERE slug = ${quiz.slug} FOR UPDATE`;
    const [{ runs }] = await tx<[{ runs: number }]>`SELECT count(*)::int AS runs FROM podcast_quiz_runs WHERE slug = ${quiz.slug}`;
    if (stored && runs > 0 && (fixed(stored.questions) !== fixed(quiz.questions) || optionMoved(stored.questions, quiz.questions))) {
      throw new Error(`${runs} players have started this quiz: its questions can be corrected, but no question or option added, moved or removed. Nothing stored`);
    }
    const [row] = await tx<[{ is_open: boolean }]>`
      INSERT INTO podcast_quizzes (slug, title, questions, is_open)
      VALUES (${quiz.slug}, ${quiz.title}, ${tx.json(quiz.questions as never)}, ${open ?? false})
      ON CONFLICT (slug) DO UPDATE SET title = EXCLUDED.title, questions = EXCLUDED.questions,
        is_open = CASE WHEN ${open !== undefined} THEN EXCLUDED.is_open ELSE podcast_quizzes.is_open END
      RETURNING is_open
    `;
    return { runs, open: row.is_open };
  }) as Promise<{ runs: number; open: boolean }>;
}
