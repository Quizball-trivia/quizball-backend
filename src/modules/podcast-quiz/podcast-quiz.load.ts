import type postgres from 'postgres';
import type { PodcastQuiz } from './podcast-quiz.content.js';

/**
 * Stores a quiz. Once somebody has played, the same questions must stay in the same places (answers are kept by
 * place): wording, accepted spellings and clips may still be corrected, questions may not be added, moved or removed.
 * `open` left out keeps the quiz as it is (a new one starts closed).
 */
export async function storePodcastQuiz(sql: postgres.Sql, quiz: PodcastQuiz, open: boolean | undefined): Promise<{ runs: number; open: boolean }> {
  return sql.begin(async (transaction) => {
    const tx = transaction as unknown as postgres.Sql;
    await tx`SET LOCAL statement_timeout = '15s'`;
    // Runs take a share lock on this row when they start, so none can start while the check below holds.
    const [stored] = await tx<Array<{ questions: Array<{ id: string }> }>>`SELECT questions FROM podcast_quizzes WHERE slug = ${quiz.slug} FOR UPDATE`;
    const [{ runs }] = await tx<[{ runs: number }]>`SELECT count(*)::int AS runs FROM podcast_quiz_runs WHERE slug = ${quiz.slug}`;
    if (stored && runs > 0 && stored.questions.map((q) => q.id).join() !== quiz.questions.map((q) => q.id).join()) {
      throw new Error(`${runs} players have started this quiz: its questions can be corrected, not added, moved or removed. Nothing stored`);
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
