import { describe, expect, it } from 'vitest';

import {
  validateQuestionContent,
  blockingIssues,
  type QuestionContentIssue,
} from '../../src/modules/questions/question-content-validation.js';

const prompt = (en: string, ka = 'ქართული ტექსტი') => ({ en, ka });

const codes = (issues: QuestionContentIssue[]) => issues.map((issue) => issue.code);

function orderItem(labelEn: string, labelKa: string, sortValue: number) {
  return {
    id: `item-${sortValue}`,
    label: { en: labelEn, ka: labelKa },
    details: null,
    emoji: null,
    sort_value: sortValue,
  };
}

describe('validateQuestionContent', () => {
  describe('corruption and locales', () => {
    it('blocks [object Object] anywhere in the payload', () => {
      const issues = validateQuestionContent({
        type: 'career_path',
        prompt: prompt('Whose career path is this?'),
        payload: {
          type: 'career_path',
          clubs: [{ en: 'Monaco', ka: '[object Object]' }, { en: 'Juventus', ka: 'იუვენტუსი' }],
          display_answer: { en: 'Paul Pogba', ka: 'პოლ პოგბა' },
          accepted_answers: ['Paul Pogba', 'Pogba', 'პოლ პოგბა'],
        },
      });
      expect(codes(blockingIssues(issues))).toContain('corrupted-string');
    });

    it('blocks a prompt with missing Georgian', () => {
      const issues = validateQuestionContent({
        type: 'mcq_single',
        prompt: { en: 'Who won?', ka: '' },
        payload: {
          type: 'mcq_single',
          options: [
            { id: 'A', text: { en: 'Brazil', ka: 'ბრაზილია' }, is_correct: true },
            { id: 'B', text: { en: 'Italy', ka: 'იტალია' }, is_correct: false },
          ],
        },
      });
      expect(codes(blockingIssues(issues))).toContain('missing-locale');
    });
  });

  describe('put_in_order', () => {
    it('blocks the self-solving year pattern (visible years match answer order)', () => {
      const issues = validateQuestionContent({
        type: 'put_in_order',
        prompt: prompt('Order these Liverpool CL victories by year, earliest first.'),
        payload: {
          type: 'put_in_order',
          direction: 'asc',
          prompt: prompt('Order these Liverpool CL victories by year, earliest first.'),
          items: [
            orderItem('1977 (Rome)', '1977 (რომი)', 1),
            orderItem('1984 (Rome)', '1984 (რომი)', 2),
            orderItem('2005 (Istanbul)', '2005 (სტამბული)', 3),
            orderItem('2019 (Madrid)', '2019 (მადრიდი)', 4),
          ],
        },
      });
      expect(codes(blockingIssues(issues))).toContain('ordering-value-leak');
    });

    it('allows years as context when they do not sort in answer order', () => {
      const issues = validateQuestionContent({
        type: 'put_in_order',
        prompt: prompt('Order these England players by goals at a single World Cup, fewest to most.'),
        payload: {
          type: 'put_in_order',
          direction: 'asc',
          prompt: prompt('Order these England players by goals, fewest to most.'),
          items: [
            orderItem('Jermain Defoe 2010', 'ჯერმეინ დეფო 2010', 1),
            orderItem('Michael Owen 1998', 'მაიკლ ოუენი 1998', 2),
            orderItem('Geoff Hurst 1966', 'ჯეფ ჰერსტი 1966', 3),
            orderItem('Harry Kane 2018', 'ჰარი კეინი 2018', 4),
          ],
        },
      });
      expect(codes(blockingIssues(issues))).not.toContain('ordering-value-leak');
    });

    it('downgrades a 3-item leak to review (monotonic-by-chance rate too high)', () => {
      const issues = validateQuestionContent({
        type: 'put_in_order',
        prompt: prompt('Order these transfers, most recent first.'),
        payload: {
          type: 'put_in_order',
          direction: 'desc',
          prompt: prompt('Order these transfers, most recent first.'),
          items: [
            orderItem('Rice (2023)', 'რაისი (2023)', 1),
            orderItem('Pepe (2019)', 'პეპე (2019)', 2),
            orderItem('Aubameyang (2018)', 'ობამეიანგი (2018)', 3),
          ],
        },
      });
      const leak = issues.find((issue) => issue.code === 'ordering-value-leak');
      expect(leak?.severity).toBe('review');
      expect(codes(blockingIssues(issues))).not.toContain('ordering-value-leak');
    });

    it('blocks tied sort values', () => {
      const issues = validateQuestionContent({
        type: 'put_in_order',
        prompt: prompt('Order these.'),
        payload: {
          type: 'put_in_order',
          direction: 'asc',
          prompt: prompt('Order these.'),
          items: [
            orderItem('One', 'ერთი', 1),
            orderItem('Two', 'ორი', 1),
            orderItem('Three', 'სამი', 2),
          ],
        },
      });
      expect(codes(blockingIssues(issues))).toContain('tied-sort-values');
    });

    it('blocks stored values that do not give the ranked order, and leaves rank-only questions alone', () => {
      const blockers = (values: Array<number | undefined>, direction: string) =>
        codes(blockingIssues(validateQuestionContent({
          type: 'put_in_order',
          prompt: prompt('Order these.'),
          payload: {
            type: 'put_in_order',
            direction,
            prompt: prompt('Order these.'),
            items: ['One', 'Two', 'Three'].map((name, i) => ({ ...orderItem(name, 'სახელი', i + 1), value: values[i] })),
          },
        })));
      expect(blockers([1, 5, 9], 'asc')).toEqual([]);
      expect(blockers([9, 5, 1], 'desc')).toEqual([]);
      expect(blockers([undefined, undefined, undefined], 'asc')).toEqual([]);
      expect(blockers([1, 5, 5], 'asc')).toContain('order-value-mismatch');
      expect(blockers([1, 9, 5], 'asc')).toContain('order-value-mismatch');
      expect(blockers([1, undefined, 9], 'asc')).toContain('order-value-mismatch');
    });
  });

  describe('typed-answer coverage', () => {
    const baseClue = {
      type: 'clue_chain',
      display_answer: { en: 'Kyle Walker', ka: 'კაილ უოკერი' },
      clues: [{ type: 'text', content: { en: 'Clue one', ka: 'მინიშნება ერთი' } }],
    };

    it('blocks when the Georgian display answer is not accepted', () => {
      const issues = validateQuestionContent({
        type: 'clue_chain',
        prompt: prompt('Who am I?'),
        payload: { ...baseClue, accepted_answers: ['Kyle Walker', 'Walker'] },
      });
      const blockers = blockingIssues(issues);
      expect(codes(blockers)).toContain('display-answer-not-accepted');
      expect(blockers.find((b) => b.code === 'display-answer-not-accepted')?.path).toBe(
        'payload.display_answer.ka'
      );
    });

    it('marks thin alias coverage as review, not block', () => {
      const issues = validateQuestionContent({
        type: 'clue_chain',
        prompt: prompt('Who am I?'),
        payload: { ...baseClue, accepted_answers: ['Kyle Walker', 'კაილ უოკერი'] },
      });
      const thin = issues.find((issue) => issue.code === 'thin-aliases');
      expect(thin?.severity).toBe('review');
      expect(codes(blockingIssues(issues))).not.toContain('thin-aliases');
    });
  });

  describe('high_low and options', () => {
    it('blocks tied matchup values', () => {
      const issues = validateQuestionContent({
        type: 'high_low',
        prompt: prompt('Who has more titles?'),
        payload: {
          type: 'high_low',
          stat_label: prompt('Titles'),
          matchups: [
            {
              id: 'm1',
              left_name: { en: 'Milan', ka: 'მილანი' },
              left_value: 7,
              right_name: { en: 'Inter', ka: 'ინტერი' },
              right_value: 7,
            },
          ],
        },
      });
      expect(codes(blockingIssues(issues))).toContain('tied-matchup');
    });

    it('blocks duplicate option texts', () => {
      const issues = validateQuestionContent({
        type: 'mcq_single',
        prompt: prompt('Who scored?'),
        payload: {
          type: 'mcq_single',
          options: [
            { id: 'A', text: { en: 'Pelé', ka: 'პელე' }, is_correct: true },
            { id: 'B', text: { en: 'Pele', ka: 'პელე' }, is_correct: false },
          ],
        },
      });
      expect(codes(blockingIssues(issues))).toContain('duplicate-options');
    });
  });
});

describe('broken words', () => {
  const question = (explanation: Record<string, string>, ka = 'ვორტაკი') => ({
    type: 'mcq_single', prompt: { en: 'Who scored for Lunara?', ka: 'ვინ გაიტანა ლუნარაში?' }, explanation,
    payload: { options: [{ text: { en: 'Vortak', ka }, is_correct: true }, { text: { en: 'Morlak', ka: 'მორლაკი' }, is_correct: false }] },
  });
  const broken = (input: Parameters<typeof validateQuestionContent>[0]) => validateQuestionContent(input).filter((i) => i.code === 'broken-word');
  it('keeps a question with a word half in another alphabet from going live, wherever it stands', () => {
    expect(broken(question({ en: 'Vortak won the treble.', ka: 'ვორტაკმა требლი მოიგო.' }))).toMatchObject([{ path: 'explanation.ka', severity: 'block', message: expect.stringContaining('"требლი"') }]);
    expect(broken(question({ en: 'Vortak.', ka: 'ვორტაკი.' }, 'ვორtაკი'))).toMatchObject([{ path: 'payload.options[0].text.ka' }]);
    expect(broken(question({ en: 'It made it 3-1.', ru: 'Гол made it 3:1.' }))).toMatchObject([{ path: 'explanation.ru', message: expect.stringContaining('"made", "it"') }]);
  });
  it('lets names, short names and quoted originals through', () => {
    expect(broken(question({ en: 'VAR ruled it out at FC Lunara, "Més que una lluna".', ka: 'VARის გამო არ ჩაითვალა, FC ლუნარა, „Més que una lluna“.', el: 'Το play-off με το VAR.' }))).toEqual([]);
  });
});
