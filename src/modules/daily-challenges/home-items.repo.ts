import { sql } from '../../db/index.js';
import type { QuestionContentRow } from './daily-challenges.types.js';

export interface HomeItem { id: string; difficulty: string }
export interface HomeServed { question_id: string; day: string; times: number }

export const homeItemsRepo = {
  /** The country's items of one daily that passed every check. A category made for one country is switched off for the open draws, not for these. */
  listStock(challengeType: string, market: string, questionType: string): Promise<HomeItem[]> {
    return sql<HomeItem[]>`
      SELECT q.id, q.difficulty
      FROM daily_home_items h
      JOIN questions q ON q.id = h.question_id
      JOIN question_payloads qp ON qp.question_id = q.id
      WHERE h.challenge_type = ${challengeType} AND h.market = ${market} AND h.out_at IS NULL AND h.ready_at IS NOT NULL
        AND q.type = ${questionType} AND q.status = 'published' AND q.visibility = 'public' AND q.ranked_eligible = true
        AND NOT (qp.payload ? 'image')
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

  listServed(userId: string, challengeType: string): Promise<HomeServed[]> {
    return sql<HomeServed[]>`
      SELECT question_id, day::text AS day, times FROM daily_home_served
      WHERE user_id = ${userId} AND challenge_type = ${challengeType}
    `;
  },

  /** A daily opened again on the same day counts once. */
  async recordServed(userId: string, challengeType: string, ids: string[], day: string): Promise<void> {
    await sql`
      INSERT INTO daily_home_served (user_id, challenge_type, question_id, day)
      SELECT ${userId}, ${challengeType}, id, ${day}::date FROM unnest(${sql.array(ids)}::uuid[]) AS id
      ON CONFLICT (user_id, challenge_type, question_id) DO UPDATE
        SET times = daily_home_served.times + 1, day = EXCLUDED.day
        WHERE daily_home_served.day < EXCLUDED.day
    `;
  },
};
