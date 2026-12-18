import { expect, it, vi } from 'vitest';
import type { TransactionSql } from '../../../../src/db/index.js';
import { drawBoard } from '../../../../src/modules/partners/games/quiz-board/quiz-board.content.js';

const valid = [1, 2, 3].flatMap(category => ['easy', 'medium', 'hard'].map(difficulty => ({
  id: category + difficulty, category_id: String(category), category_name: { en: String(category) },
  difficulty, prompt: { en: 'Question' },
  payload: { options: [0, 1, 2, 3].map(i => ({ text: { en: String(i) }, is_correct: i === 0 })) },
})));

it('uses spare unseen slots when one of the first nine payloads is malformed', async () => {
  const malformed = { ...valid[0], payload: {} };
  const tx = vi.fn().mockResolvedValueOnce([malformed, ...valid.slice(1)]).mockResolvedValueOnce([malformed, ...valid]);
  const result = await drawBoard(tx as unknown as TransactionSql, 'player');
  expect(result.flatMap(c => c.questions.map(q => q.questionId))).toEqual(valid.map(q => q.id));
  expect(tx.mock.calls.map(call => call[2])).toEqual([true, true]);
});

it('allows previously served questions only after exhausting unseen candidates', async () => {
  const tx = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce(valid);
  expect(await drawBoard(tx as unknown as TransactionSql, 'player')).toHaveLength(3);
  expect(tx.mock.calls.map(call => call[2])).toEqual([true, true, false]);
});
