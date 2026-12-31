import { sql } from '../../db/index.js';
import type { QuestionContentRow } from './daily-challenges.types.js';

// The questions of the bank that the draw for a country named (harness.local_draw: who may get which is said there, and
// nowhere else).

export const homeItemsRepo = {
  /** `for_one_country`: made for it alone, in a category that no player knows. */
  listRows(ids: string[]): Promise<Array<QuestionContentRow & { for_one_country: boolean }>> {
    return sql<Array<QuestionContentRow & { for_one_country: boolean }>>`
      SELECT q.id, q.category_id, q.difficulty, q.prompt, q.explanation, qp.payload, c.name AS category_name, q.visibility = 'local' AS for_one_country
      FROM questions q
      JOIN question_payloads qp ON qp.question_id = q.id
      JOIN categories c ON c.id = q.category_id
      WHERE q.id = ANY(${sql.array(ids)}::uuid[]) AND q.status = 'published'
    `;
  },
};
