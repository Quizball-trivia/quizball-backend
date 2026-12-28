import { expect, it, vi } from 'vitest';
import { generatedOptions, prepareEditionCheck, publicQuestionBuilder } from '../../src/modules/campaign-quizzes/campaign-quizzes.questions.js';
import { questionPayloadSchema } from '../../src/modules/questions/questions.schemas.js';

it('checks all editions with one parse per row, including collapsed translations', () => {
  const rows = ['Ada', 'Bea', 'Caro', 'Dora'].map((name, index) => {
    const prompt = { en: 'Name ' + index, tr: 'Kim ' + index, de: 'Wer ' + index };
    return {
      id: String(index), display_order: index, difficulty: 'easy' as const, prompt, explanation: prompt,
      payload: {
        type: 'clue_chain' as const, accepted_answers: [name],
        clues: [{ type: 'text', content: prompt }, { type: 'text', content: prompt }],
        display_answer: { en: name, tr: name, de: index === 1 ? 'Ada' : name },
      },
    };
  });
  const parse = vi.spyOn(questionPayloadSchema, 'safeParse');
  try {
    const check = prepareEditionCheck(rows);
    expect(check('tr')).toBe(true);
    expect(check('de')).toBe(false);
    expect(parse).toHaveBeenCalledTimes(rows.length);
    parse.mockClear();
    const questions = rows.map(publicQuestionBuilder(rows, 'tr'));
    expect(parse).not.toHaveBeenCalled();
    for (const [i, question] of questions.entries()) {
      const options = generatedOptions(rows[i], rows, 'tr');
      expect(question.options).toEqual(options.map(({ id, text }) => ({ id, text })));
      expect(options.find(o => o.isCorrect)?.text).toBe(rows[i].payload.display_answer.tr);
    }
    parse.mockClear();
    rows[1].payload.display_answer.de = 'Bea';
    expect(prepareEditionCheck(rows)('de')).toBe(true);
    expect(parse).toHaveBeenCalledTimes(1);
    rows[1].payload.clues = [];
    expect(() => publicQuestionBuilder(rows, 'tr')(rows[1])).toThrow('invalid');
  } finally { parse.mockRestore(); }
});

it('offers no wrong answer that reads as the right one or as another wrong one', () => {
  const row = (name: string, index: number) => ({
    id: String(index), display_order: index, difficulty: 'easy' as const, prompt: { en: 'Name ' + index }, explanation: { en: 'x' },
    payload: { type: 'clue_chain' as const, accepted_answers: [name], clues: [1, 2].map(() => ({ type: 'text', content: { en: 'x' } })), display_answer: { en: name } },
  });
  const rows = ['The Crabs', 'crabs', 'Lobsters', 'The Lobsters', 'Shrimps', 'Mussels'].map(row);
  const texts = generatedOptions(rows[0], rows, 'en').map((o) => o.text.replace('The ', ''));
  expect(texts.sort()).toEqual(['Crabs', 'Lobsters', 'Mussels', 'Shrimps']);
  expect(() => generatedOptions(rows[0], rows.slice(0, 5), 'en')).toThrow('three answer distractors');
});
