import { sql } from '../../db/index.js';
import type { QuestionContentRow } from './daily-challenges.types.js';

export interface HomeItem {
  id: string;
  difficulty: string;
}

export const homeItemsRepo = {
  /**
   * The country's items of one daily that passed every check and that a person approved for this very country: what anybody
   * said last of it there is "good" (harness.content_marks, one row a person; an undo takes the row back). Rejected, sent back
   * for an edit or never looked at: not in it.
   */
  listStock(challengeType: string, market: string, questionType: string): Promise<HomeItem[]> {
    return sql<HomeItem[]>`
      SELECT q.id, q.difficulty
      FROM daily_home_items h
      JOIN questions q ON q.id = h.question_id
      JOIN question_payloads qp ON qp.question_id = q.id
      WHERE h.challenge_type = ${challengeType} AND h.market = ${market} AND h.out_at IS NULL AND h.ready_at IS NOT NULL
        AND q.type = ${questionType} AND q.status = 'published' AND q.visibility = 'public' AND q.ranked_eligible = true
        AND NOT (qp.payload ? 'image')
        AND 'good' = (
          SELECT m.mark FROM harness.content_marks m
          WHERE m.game = 'local-' || h.challenge_type AND m.shelf = 'home:' || h.market AND m.item_id = h.question_id::text
          ORDER BY m.marked_at DESC, m.mark LIMIT 1
        )
      ORDER BY q.id
    `;
  },

  listRows(ids: string[]): Promise<QuestionContentRow[]> {
    return sql<QuestionContentRow[]>`
      SELECT q.id, q.category_id, q.difficulty, q.prompt, q.explanation, qp.payload, c.name AS category_name
      FROM questions q
      JOIN question_payloads qp ON qp.question_id = q.id
      JOIN categories c ON c.id = q.category_id
      WHERE q.id = ANY(${sql.array(ids)}::uuid[])
    `;
  },
};
