import { describe, expect, it } from 'vitest';
import { podcastQuizSchema, type PodcastQuizQuestion } from '../../src/modules/podcast-quiz/podcast-quiz.content.js';
import { ANSWER_GRACE_MS, ANSWER_SECONDS, isRight, mixedOrder, publicQuestion, settle, solution } from '../../src/modules/podcast-quiz/podcast-quiz.rules.js';

const clip = { youtube: 'Vu-N7uoVY6U', start: 10, end: 20 };
const base = { prompt: 'კითხვა', answer: 'პასუხი ათი', episode: 300, clip };
const choice = { ...base, id: 'q1', kind: 'choice', options: ['ა', 'ბ', 'გ'], right: 1 } as PodcastQuizQuestion;
const tf = { ...base, id: 'q2', kind: 'true_false', right: false } as PodcastQuizQuestion;
const typed = { ...base, id: 'q3', kind: 'typed', accepted: ['12', 'თორმეტი'], answer: '12 კლუბი' } as PodcastQuizQuestion;
const order = { ...base, id: 'q4', kind: 'order', options: ['ერთი', 'ორი', 'სამი', 'ოთხი'] } as PodcastQuizQuestion & { kind: 'order' };
const number = { ...base, id: 'q5', kind: 'number', right: 7400, within: 100, unit: 'ლარი' } as PodcastQuizQuestion;
const quiz = { slug: 'test', title: 'ტესტი', questions: [choice, tf, typed, order, number] };

describe('podcast quiz content', () => {
  it('accepts every kind and refuses what could not be played', () => {
    expect(podcastQuizSchema.safeParse(quiz).success).toBe(true);
    const bad = (q: object) => podcastQuizSchema.safeParse({ ...quiz, questions: [q] }).success;
    expect(bad({ ...choice, right: 3 })).toBe(false);
    expect(bad({ ...choice, options: ['ა', 'ა'], right: 0 })).toBe(false);
    expect(bad({ ...choice, clip: { ...clip, end: 60 } })).toBe(false);
    expect(bad({ ...choice, clip: { start: 1, end: 5 } })).toBe(false);
    expect(bad({ ...choice, clip: { url: 'https:///a.mp4', start: 1, end: 5 } })).toBe(false);
    expect(podcastQuizSchema.safeParse({ ...quiz, questions: [choice, choice] }).success).toBe(false);
  });
});

describe('podcast quiz rules', () => {
  it('never tells the answer, the episode or the clip with the question', () => {
    for (const q of [choice, tf, typed, order, number]) {
      expect(Object.keys(publicQuestion('run', q)).sort()).toEqual(['clues', 'kind', 'options', 'prompt', 'unit']);
      expect(JSON.stringify(publicQuestion('run', q))).not.toMatch(/პასუხი|Vu-N7|12|7400|within|100/);
    }
  });

  it('marks each kind', () => {
    expect([isRight('r', choice, 1), isRight('r', choice, 0), isRight('r', choice, null)]).toEqual([true, false, false]);
    expect([isRight('r', tf, false), isRight('r', tf, true), isRight('r', tf, 0), isRight('r', tf, null)]).toEqual([true, false, false, false]);
    expect([isRight('r', typed, 'თორმეტი'), isRight('r', typed, '12 კლუბი'), isRight('r', typed, '13'), isRight('r', typed, '')]).toEqual([true, true, false, false]);
  });

  it('takes a number within its margin only', () => {
    expect([7400, 7300, 7500, 7299, 7501].map((n) => isRight('r', number, n))).toEqual([true, true, true, false, false]);
    expect(isRight('r', number, '7400')).toBe(false);
  });

  it('mixes an order question per run, never hands it over solved, and marks the order chosen on screen', () => {
    for (let i = 0; i < 200; i += 1) {
      const run = `run-${i}`;
      const shown = publicQuestion(run, order).options!;
      expect(shown).not.toEqual(order.options);
      expect([...shown].sort()).toEqual([...order.options].sort());
      const right = order.options.map((line) => shown.indexOf(line));
      expect(solution(run, order).order).toEqual(right);
      expect(isRight(run, order, right)).toBe(true);
      expect(isRight(run, order, [...right].reverse())).toBe(false);
      expect(isRight(run, order, right.slice(1))).toBe(false);
      expect(isRight(run, order, right.map(() => right[0]!))).toBe(false);
    }
    expect(mixedOrder('a', order)).toEqual(mixedOrder('a', order));
  });

  it('a late answer is no answer; the time counted never passes the limit', () => {
    const limit = ANSWER_SECONDS * 1000;
    expect(settle('r', choice, 1, 4_200)).toEqual({ a: 1, ok: true, ms: 4_200 });
    expect(settle('r', choice, 1, limit + ANSWER_GRACE_MS)).toEqual({ a: 1, ok: true, ms: limit });
    expect(settle('r', choice, 1, limit + ANSWER_GRACE_MS + 1)).toEqual({ a: null, ok: false, ms: limit });
    expect(settle('r', tf, null, limit)).toEqual({ a: null, ok: false, ms: limit });
  });
});
