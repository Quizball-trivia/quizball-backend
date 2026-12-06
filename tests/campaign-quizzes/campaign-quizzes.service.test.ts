import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/modules/campaign-quizzes/campaign-quizzes.repo.js', () => ({
  campaignQuizzesRepo: {
    getVisibleQuiz: vi.fn(),
    loadSetVersion: vi.fn().mockResolvedValue(null),
    getPageSlugs: vi.fn().mockResolvedValue({}),
    listPublishedSlugs: vi.fn().mockResolvedValue([]),
    getQuestionSet: vi.fn(),
    getRelatedPages: vi.fn(),
    getAdminPage: vi.fn(),
    getQuestionSetHealth: vi.fn(),
    isAttachableQuestionSet: vi.fn(),
    countQuestionSetConsumers: vi.fn(),
    slugExists: vi.fn(),
    createAdminPage: vi.fn(),
    updateAdminPage: vi.fn(),
    createRevision: vi.fn(),
    getRevision: vi.fn(),
    publish: vi.fn(),
    getPublishedQuiz: vi.fn(),
    getRating: vi.fn(),
    upsertGuestRating: vi.fn(),
  },
}));

import { campaignQuizzesRepo } from '../../src/modules/campaign-quizzes/campaign-quizzes.repo.js';
import { campaignQuizzesService } from '../../src/modules/campaign-quizzes/campaign-quizzes.service.js';

const question = {
  id: '6c6b8d10-8b8e-4d12-9a10-000000000001',
  display_order: 1,
  difficulty: 'easy' as const,
  prompt: {
    en: 'Who managed Liverpool?',
    es: '¿Quién entrenó al Liverpool?',
    ru: 'Кто тренировал «Ливерпуль»?',
  },
  explanation: {
    en: 'Jürgen Klopp managed Liverpool.',
    es: 'Jürgen Klopp entrenó al Liverpool.',
    ru: 'Юрген Клопп тренировал «Ливерпуль».',
  },
  payload: {
    type: 'mcq_single',
    options: [
      { id: 'a', text: { en: 'Rafael Benítez', es: 'Rafael Benítez' }, is_correct: false },
      { id: 'b', text: { en: 'Jürgen Klopp', es: 'Jürgen Klopp', ru: 'Юрген Клопп' }, is_correct: true },
      { id: 'c', text: { en: 'Brendan Rodgers' }, is_correct: false },
      { id: 'd', text: { en: 'Steven Gerrard' }, is_correct: false },
    ],
  },
};

const quizRow = {
  slug: 'liverpool',
  title: 'Liverpool Quiz',
  internal_name: 'Liverpool Quiz',
  page_category: 'team' as const,
  status: 'published' as const,
  question_source: 'existing' as const,
  question_set_slug: 'liverpool',
  h1: 'Liverpool Quiz',
  lede: null,
  about_heading: null,
  about_blocks: [],
  score_cta: null,
  footer_banner_text: null,
  footer_button_label: 'Play Ranked',
  hero_image_url: null,
  hero_image_alt: null,
  seo_title: 'Liverpool Quiz',
  meta_description: null,
  og_image_url: null,
  og_image_alt: null,
  breadcrumb_label: 'Liverpool Quiz',
  locale_mode: 'en_only' as const,
  ka_seo_title: null,
  ka_meta_description: null,
  ka_h1: null,
  ka_lede: null,
  es_title: 'Quiz del Liverpool',
  es_h1: 'Quiz del Liverpool',
  es_seo_title: 'Quiz del Liverpool | QuizBall',
  es_meta_description: 'Quiz del Liverpool gratis.',
  es_breadcrumb_label: 'Quiz del Liverpool',
  es_lede: null,
  es_about_heading: null,
  es_about_blocks: null,
  es_hero_image_alt: null,
  es_og_image_alt: null,
  es_score_cta: null,
  es_footer_banner_text: null,
  es_footer_button_label: null,
  ru_title: 'Викторина по «Ливерпулю»',
  ru_h1: 'Викторина по «Ливерпулю»',
  ru_seo_title: 'Викторина по «Ливерпулю» | QuizBall',
  ru_meta_description: 'Бесплатная викторина по «Ливерпулю».',
  ru_breadcrumb_label: 'Викторина по «Ливерпулю»',
  ru_lede: null,
  ru_about_heading: null,
  ru_about_blocks: null,
  ru_hero_image_alt: null,
  ru_og_image_alt: null,
  ru_score_cta: null,
  ru_footer_banner_text: null,
  ru_footer_button_label: null,
  scheduled_publish_at: null,
  published_at: new Date().toISOString(),
  unpublished_at: null,
  preview_token: 'de6bd11f-27ee-4721-9586-7f561bfd27e2',
  hub_order: 1,
  is_hub_pinned: false,
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
};

describe('campaignQuizzesService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(campaignQuizzesRepo.getVisibleQuiz).mockResolvedValue(quizRow);
    vi.mocked(campaignQuizzesRepo.getPublishedQuiz).mockResolvedValue(quizRow);
    vi.mocked(campaignQuizzesRepo.getQuestionSet).mockResolvedValue([question]);
    vi.mocked(campaignQuizzesRepo.getRelatedPages).mockResolvedValue([]);
    vi.mocked(campaignQuizzesRepo.getRating).mockResolvedValue({
      average: '4.75',
      count: 12,
    });
    vi.mocked(campaignQuizzesRepo.isAttachableQuestionSet).mockResolvedValue(true);
    vi.mocked(campaignQuizzesRepo.countQuestionSetConsumers).mockResolvedValue(0);
  });

  it('returns crawlable prompts and options without leaking the answer key', async () => {
    const quiz = await campaignQuizzesService.getQuiz('liverpool');

    expect(quiz.questions).toEqual([
      {
        id: question.id,
        position: 1,
        difficulty: 'easy',
        type: 'mcq_single',
        prompt: 'Who managed Liverpool?',
        details: [],
        image_url: null,
        options: [
          { id: 'a', text: 'Rafael Benítez' },
          { id: 'b', text: 'Jürgen Klopp' },
          { id: 'c', text: 'Brendan Rodgers' },
          { id: 'd', text: 'Steven Gerrard' },
        ],
      },
    ]);
    expect(JSON.stringify(quiz)).not.toContain('is_correct');
    expect(quiz.rating).toEqual({ average: 4.75, count: 12 });
    expect(quiz.difficulty_counts).toEqual({ easy: 1, medium: 0, hard: 0 });
  });

  it('hard-blocks publishing when an attached set contains a ranked-eligible question', async () => {
    vi.mocked(campaignQuizzesRepo.getAdminPage).mockResolvedValue({
      ...quizRow,
      lede: 'A complete lede with enough copy for the page.',
      about_heading: 'About this quiz',
      about_blocks: [{ id: 'one', type: 'paragraph', text: 'About copy.' }],
      score_cta: 'You scored {score}.',
      footer_banner_text: 'Play ranked.',
      hero_image_url: 'categories/liverpool-v2.webp',
      hero_image_alt: 'Liverpool artwork',
      meta_description: 'Free Liverpool quiz.',
      question_count: 10,
    });
    vi.mocked(campaignQuizzesRepo.getQuestionSetHealth).mockResolvedValue({
      count: 10,
      public_only_count: 9,
    });

    await expect(
      campaignQuizzesService.publish('liverpool', { scheduled_publish_at: null }, 'admin-id'),
    ).rejects.toMatchObject({ statusCode: 422 });
    expect(campaignQuizzesRepo.publish).not.toHaveBeenCalled();
  });

  it('does not allow a ranked-pool question set to be attached to a draft', async () => {
    vi.mocked(campaignQuizzesRepo.slugExists).mockResolvedValue(false);
    vi.mocked(campaignQuizzesRepo.getQuestionSetHealth).mockResolvedValue({
      count: 10,
      public_only_count: 9,
    });

    await expect(
      campaignQuizzesService.createAdmin({
        internal_name: 'Arsenal Quiz',
        slug: 'arsenal',
        category: 'team',
        h1: 'Arsenal Quiz',
        lede: 'A complete Arsenal quiz lede.',
        question_set_slug: 'ranked-arsenal',
        about_heading: 'About this Arsenal quiz',
        about_blocks: [{ id: 'intro', type: 'paragraph', text: 'About copy.' }],
        score_cta: 'You scored {score}.',
        footer_banner_text: 'Play ranked.',
        footer_button_label: 'Sign up free',
        related_slugs: ['liverpool', 'everton', 'tottenham'],
        hero_image_url: 'campaign-quizzes/arsenal.webp',
        hero_image_alt: 'Arsenal category artwork',
        seo_title: 'Arsenal Quiz | QuizBall',
        meta_description: 'Free Arsenal quiz.',
        og_image_url: null,
        og_image_alt: null,
        breadcrumb_label: 'Arsenal Quiz',
        locale_mode: 'en_only',
        ka_seo_title: null,
        ka_meta_description: null,
        ka_h1: null,
        ka_lede: null,
      }, 'admin-id'),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(campaignQuizzesRepo.isAttachableQuestionSet).toHaveBeenCalledWith('ranked-arsenal');
    expect(campaignQuizzesRepo.getQuestionSetHealth).toHaveBeenCalledWith('ranked-arsenal');
    expect(campaignQuizzesRepo.createAdminPage).not.toHaveBeenCalled();
  });

  it('does not expose a manually owned set for reuse by another page', async () => {
    vi.mocked(campaignQuizzesRepo.slugExists).mockResolvedValue(false);
    vi.mocked(campaignQuizzesRepo.isAttachableQuestionSet).mockResolvedValue(false);

    await expect(
      campaignQuizzesService.createAdmin({
        internal_name: 'Arsenal Quiz',
        slug: 'arsenal',
        category: 'team',
        h1: 'Arsenal Quiz',
        lede: 'A complete Arsenal quiz lede.',
        question_source: 'existing',
        question_set_slug: 'manual-liverpool',
        manual_questions: [],
        about_heading: 'About this Arsenal quiz',
        about_blocks: [{ id: 'intro', type: 'paragraph', text: 'About copy.' }],
        score_cta: 'You scored {score}.',
        footer_banner_text: 'Play ranked.',
        footer_button_label: 'Sign up free',
        related_slugs: ['liverpool', 'everton', 'tottenham'],
        hero_image_url: 'campaign-quizzes/arsenal.webp',
        hero_image_alt: 'Arsenal category artwork',
        seo_title: 'Arsenal Quiz | QuizBall',
        meta_description: 'Free Arsenal quiz.',
        og_image_url: null,
        og_image_alt: null,
        breadcrumb_label: 'Arsenal Quiz',
        locale_mode: 'en_only',
        ka_seo_title: null,
        ka_meta_description: null,
        ka_h1: null,
        ka_lede: null,
      }, 'admin-id'),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(campaignQuizzesRepo.isAttachableQuestionSet).toHaveBeenCalledWith('manual-liverpool');
    expect(campaignQuizzesRepo.createAdminPage).not.toHaveBeenCalled();
  });

  it('does not overwrite a self-owned question set while another page consumes it', async () => {
    vi.mocked(campaignQuizzesRepo.getAdminPage).mockResolvedValue({
      ...quizRow,
      question_count: 10,
    });
    vi.mocked(campaignQuizzesRepo.countQuestionSetConsumers).mockResolvedValue(1);

    await expect(
      campaignQuizzesService.updateAdmin('liverpool', {
        internal_name: 'Liverpool Quiz',
        slug: 'liverpool',
        category: 'team',
        h1: 'Liverpool Quiz',
        lede: 'A complete Liverpool quiz lede.',
        question_source: 'manual',
        question_set_slug: 'liverpool',
        manual_questions: [{
          prompt: 'Who managed Liverpool?',
          difficulty: 'easy',
          options: ['Rafael Benítez', 'Jürgen Klopp', 'Brendan Rodgers', 'Steven Gerrard'],
          correct_option: 'b',
          explanation: 'Jürgen Klopp managed Liverpool.',
        }],
        about_heading: 'About this Liverpool quiz',
        about_blocks: [{ id: 'intro', type: 'paragraph', text: 'About copy.' }],
        score_cta: 'You scored {score}.',
        footer_banner_text: 'Play ranked.',
        footer_button_label: 'Sign up free',
        related_slugs: [],
        hero_image_url: 'categories/liverpool-v2.webp',
        hero_image_alt: 'Liverpool category artwork',
        seo_title: 'Liverpool Quiz | QuizBall',
        meta_description: 'Free Liverpool quiz.',
        og_image_url: null,
        og_image_alt: null,
        breadcrumb_label: 'Liverpool Quiz',
        locale_mode: 'en_only',
        ka_seo_title: null,
        ka_meta_description: null,
        ka_h1: null,
        ka_lede: null,
      }, 'admin-id'),
    ).rejects.toMatchObject({ statusCode: 400 });

    expect(campaignQuizzesRepo.updateAdminPage).not.toHaveBeenCalled();
  });

  it('skips a malformed campaign question without failing the whole quiz', async () => {
    vi.mocked(campaignQuizzesRepo.getQuestionSet).mockResolvedValue([
      {
        ...question,
        id: '6c6b8d10-8b8e-4d12-9a10-000000000002',
        payload: null,
      },
      {
        ...question,
        display_order: 2,
      },
    ]);

    const quiz = await campaignQuizzesService.getQuiz('liverpool');

    expect(quiz.total_questions).toBe(1);
    expect(quiz.questions).toHaveLength(1);
    expect(quiz.questions[0]).toMatchObject({
      id: question.id,
      position: 2,
    });
  });

  it('serves a balanced ten-question round from the curated fifteen-question pool', async () => {
    const rows = Array.from({ length: 15 }, (_, index) => {
      const difficulty: 'easy' | 'medium' | 'hard' =
        index < 5 ? 'easy' : index < 10 ? 'medium' : 'hard';

      return {
        ...question,
        id: `6c6b8d10-8b8e-4d12-9a10-${String(index + 1).padStart(12, '0')}`,
        display_order: index + 1,
        difficulty,
      };
    });
    vi.mocked(campaignQuizzesRepo.getQuestionSet).mockResolvedValue(rows);

    const quiz = await campaignQuizzesService.getQuiz('liverpool');

    expect(quiz.total_questions).toBe(10);
    expect(quiz.questions).toHaveLength(10);
    expect(quiz.questions.map((item) => item.position)).toEqual([
      1, 2, 3, 4, 6, 7, 8, 11, 12, 13,
    ]);
    expect(quiz.questions.filter((item) => item.difficulty === 'easy')).toHaveLength(4);
    expect(quiz.questions.filter((item) => item.difficulty === 'medium')).toHaveLength(3);
    expect(quiz.questions.filter((item) => item.difficulty === 'hard')).toHaveLength(3);
  });

  it('reveals the correct option only after an answer is submitted', async () => {
    await expect(
      campaignQuizzesService.answer('liverpool', question.id, 'a'),
    ).resolves.toEqual({
      correct: false,
      correct_option_id: 'b',
      explanation: 'Jürgen Klopp managed Liverpool.',
    });
  });

  it('builds hidden-answer options from existing clue-chain questions', async () => {
    const clueRows = ['Ronaldo', 'Roberto Baggio', 'Thierry Henry', 'Zinedine Zidane'].map(
      (answer, index) => ({
        ...question,
        id: `6c6b8d10-8b8e-4d12-9a90-00000000000${index + 1}`,
        display_order: index + 1,
        prompt: { en: `Player clue ${index + 1}` },
        payload: {
          type: 'clue_chain' as const,
          clues: [
            { type: 'text' as const, content: { en: `Player clue ${index + 1}` } },
            { type: 'text' as const, content: { en: `Extra clue ${index + 1}` } },
          ],
          display_answer: { en: answer },
          accepted_answers: [answer],
        },
      }),
    );
    vi.mocked(campaignQuizzesRepo.getQuestionSet).mockResolvedValue(clueRows);

    const quiz = await campaignQuizzesService.getQuiz('guess-the-player');
    expect(quiz.questions[0]).toMatchObject({
      type: 'clue_chain',
      prompt: 'Player clue 1',
      details: ['Extra clue 1'],
    });
    expect(quiz.questions[0].options).toHaveLength(4);
    expect(quiz.questions[0].options.map((option) => option.text)).toContain('Ronaldo');
    expect(JSON.stringify(quiz)).not.toContain('accepted_answers');

    const correctOption = quiz.questions[0].options.find(
      (option) => option.text === 'Ronaldo',
    );
    await expect(
      campaignQuizzesService.answer(
        'guess-the-player',
        clueRows[0].id,
        correctOption?.id ?? '',
      ),
    ).resolves.toMatchObject({
      correct: true,
      explanation: 'Jürgen Klopp managed Liverpool.',
    });
  });

  it('accepts a guest rating keyed by a hash rather than the raw address', async () => {
    await expect(
      campaignQuizzesService.rateAsGuest('liverpool', '203.0.113.7', 4),
    ).resolves.toEqual({ average: 4.75, count: 12 });

    expect(campaignQuizzesRepo.upsertGuestRating).toHaveBeenCalledTimes(1);
    const [slug, guestKey, rating] = vi.mocked(
      campaignQuizzesRepo.upsertGuestRating,
    ).mock.calls[0];
    expect(slug).toBe('liverpool');
    expect(rating).toBe(4);
    expect(guestKey).toMatch(/^[a-f0-9]{64}$/);
    expect(guestKey).not.toContain('203.0.113.7');
  });

  it('gives the same guest a stable key per quiz but not across quizzes', async () => {
    await campaignQuizzesService.rateAsGuest('liverpool', '203.0.113.7', 4);
    await campaignQuizzesService.rateAsGuest('liverpool', '203.0.113.7', 2);
    await campaignQuizzesService.rateAsGuest('tottenham', '203.0.113.7', 5);

    const keys = vi
      .mocked(campaignQuizzesRepo.upsertGuestRating)
      .mock.calls.map((call) => call[1]);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
  });
});
