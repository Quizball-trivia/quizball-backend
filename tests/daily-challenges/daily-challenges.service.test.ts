import { beforeEach, describe, expect, it, vi } from 'vitest';

import '../setup.js';

const runInTransactionMock = vi.fn();
const listConfigsMock = vi.fn();
const listCompletionsForUserOnDayMock = vi.fn();
const getConfigMock = vi.fn();
const getCompletionForUserOnDayMock = vi.fn();
const listStatSniperCandidatesMock = vi.fn();
const listPublishedQuestionsByTypeAndCategoriesMock = vi.fn();
const listAvailableCategoriesByQuestionTypeMock = vi.fn();
const countPublishedQuestionsByTypeAndCategoriesMock = vi.fn();
const createCompletionMock = vi.fn();
const addCoinsMock = vi.fn();
const grantXpMock = vi.fn();
const deleteCompletionForUserOnDayMock = vi.fn();
const upsertConfigMock = vi.fn();
const listByIdsMock = vi.fn();
const listRecentlyServedQuestionsMock = vi.fn();
const recordServedQuestionsMock = vi.fn();
const listDistinctCompletionDaysMock = vi.fn();
const createStreakBonusAwardMock = vi.fn();
const getPendingReminderMock = vi.fn();
const canReceiveReminderEmailMock = vi.fn();
const upsertReminderMock = vi.fn();
const cancelReminderMock = vi.fn();
const getDailyFifaCardSetMock = vi.fn();
const allocateDailyFifaCardSetMock = vi.fn();
const getDailyCardDetectiveSetMock = vi.fn();
const allocateDailyCardDetectiveSetMock = vi.fn();
const listFifaCardsByIdsMock = vi.fn();
const createCardOutcomesMock = vi.fn();
const getBestCompletionScoreBeforeDayMock = vi.fn();

vi.mock('../../src/modules/daily-challenges/daily-challenges.repo.js', () => ({
  dailyChallengesRepo: {
    runInTransaction: (...args: unknown[]) => runInTransactionMock(...args),
    listConfigs: (...args: unknown[]) => listConfigsMock(...args),
    listCompletionsForUserOnDay: (...args: unknown[]) => listCompletionsForUserOnDayMock(...args),
    getConfig: (...args: unknown[]) => getConfigMock(...args),
    getCompletionForUserOnDay: (...args: unknown[]) => getCompletionForUserOnDayMock(...args),
    listStatSniperCandidates: (...args: unknown[]) => listStatSniperCandidatesMock(...args),
    listPublishedQuestionsByTypeAndCategories: (...args: unknown[]) => listPublishedQuestionsByTypeAndCategoriesMock(...args),
    listAvailableCategoriesByQuestionType: (...args: unknown[]) => listAvailableCategoriesByQuestionTypeMock(...args),
    countPublishedQuestionsByTypeAndCategories: (...args: unknown[]) => countPublishedQuestionsByTypeAndCategoriesMock(...args),
    deleteCompletionForUserOnDay: (...args: unknown[]) => deleteCompletionForUserOnDayMock(...args),
    upsertConfig: (...args: unknown[]) => upsertConfigMock(...args),
    listRecentlyServedQuestions: (...args: unknown[]) => listRecentlyServedQuestionsMock(...args),
    recordServedQuestions: (...args: unknown[]) => recordServedQuestionsMock(...args),
    listDistinctCompletionDays: (...args: unknown[]) => listDistinctCompletionDaysMock(...args),
    getPendingReminder: (...args: unknown[]) => getPendingReminderMock(...args),
    canReceiveReminderEmail: (...args: unknown[]) => canReceiveReminderEmailMock(...args),
    upsertReminder: (...args: unknown[]) => upsertReminderMock(...args),
    cancelReminder: (...args: unknown[]) => cancelReminderMock(...args),
    getDailyFifaCardSet: (...args: unknown[]) => getDailyFifaCardSetMock(...args),
    allocateDailyFifaCardSet: (...args: unknown[]) => allocateDailyFifaCardSetMock(...args),
    getDailyCardDetectiveSet: (...args: unknown[]) => getDailyCardDetectiveSetMock(...args),
    allocateDailyCardDetectiveSet: (...args: unknown[]) => allocateDailyCardDetectiveSetMock(...args),
    listFifaCardsByIds: (...args: unknown[]) => listFifaCardsByIdsMock(...args),
    getBestCompletionScoreBeforeDay: (...args: unknown[]) => getBestCompletionScoreBeforeDayMock(...args),
  },
}));

vi.mock('../../src/modules/categories/categories.repo.js', () => ({
  categoriesRepo: {
    listByIds: (...args: unknown[]) => listByIdsMock(...args),
  },
}));


// Configs in production always carry parseable settings (the completion cap
// fails closed without them); give mocked configs a generous, valid default.
function defaultSettingsFor(challengeType: string) {
  const base = { categoryIds: [] as string[] };
  switch (challengeType) {
    case 'moneyDrop': return { ...base, questionCount: 20, secondsPerQuestion: 30, startingMoney: 100000 };
    case 'countdown': return { ...base, roundCount: 10, secondsPerRound: 60 };
    case 'putInOrder': return { ...base, roundCount: 10, itemsPerRound: 5 };
    case 'highLow': return { ...base, roundCount: 10, secondsPerRound: 60 };
    case 'clues': return { ...base, questionCount: 20, secondsPerClueStep: 10 };
    case 'fifaCards': return { ...base, cardCount: 10 };
    case 'cardDetective': return { ...base, cardCount: 10 };
    default: return { ...base, questionCount: 20, secondsPerQuestion: 30 };
  }
}

describe('dailyChallengesService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listRecentlyServedQuestionsMock.mockResolvedValue([]);
    recordServedQuestionsMock.mockResolvedValue(undefined);
    getBestCompletionScoreBeforeDayMock.mockResolvedValue(null);
    runInTransactionMock.mockImplementation(async (callback: (txRepo: {
      getCompletionForUserOnDay: typeof getCompletionForUserOnDayMock;
      createCompletion: typeof createCompletionMock;
      addCoins: typeof addCoinsMock;
      grantXp: typeof grantXpMock;
      listDistinctCompletionDays: typeof listDistinctCompletionDaysMock;
      createStreakBonusAward: typeof createStreakBonusAwardMock;
    }) => Promise<unknown>) => callback({
      getCompletionForUserOnDay: (...args: unknown[]) => getCompletionForUserOnDayMock(...args),
      createCompletion: (...args: unknown[]) => createCompletionMock(...args),
      addCoins: (...args: unknown[]) => addCoinsMock(...args),
      grantXp: (...args: unknown[]) => grantXpMock(...args),
      listDistinctCompletionDays: (...args: unknown[]) => listDistinctCompletionDaysMock(...args),
      createStreakBonusAward: (...args: unknown[]) => createStreakBonusAwardMock(...args),
    }));
    listDistinctCompletionDaysMock.mockResolvedValue([]);
    createStreakBonusAwardMock.mockResolvedValue(false);
    getPendingReminderMock.mockResolvedValue(null);
    canReceiveReminderEmailMock.mockResolvedValue(true);
    cancelReminderMock.mockResolvedValue(undefined);
  });

  it('lists active challenges with per-user completion flags', async () => {
    listConfigsMock.mockResolvedValue([
      {
        challenge_type: 'moneyDrop',
        is_active: true,
        sort_order: 1,
        show_on_home: true,
        coin_reward: 100,
        xp_reward: 20,
        settings: {},
        created_at: '2026-03-15T00:00:00.000Z',
        updated_at: '2026-03-15T00:00:00.000Z',
      },
      {
        challenge_type: 'countdown',
        is_active: true,
        sort_order: 2,
        show_on_home: false,
        coin_reward: 75,
        xp_reward: 10,
        settings: {},
        created_at: '2026-03-15T00:00:00.000Z',
        updated_at: '2026-03-15T00:00:00.000Z',
      },
    ]);
    listCompletionsForUserOnDayMock.mockResolvedValue([
      {
        user_id: 'user-1',
        challenge_type: 'moneyDrop',
      },
    ]);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const result = await dailyChallengesService.listActiveChallenges('user-1');

    expect(result).toEqual([
      expect.objectContaining({
        challengeType: 'moneyDrop',
        completedToday: true,
        availableToday: false,
        showOnHome: true,
      }),
      expect.objectContaining({
        challengeType: 'countdown',
        completedToday: false,
        availableToday: true,
        showOnHome: false,
      }),
    ]);
  });

  it('ignores legacy daily challenge configs that are no longer supported', async () => {
    listConfigsMock.mockResolvedValue([
      {
        challenge_type: 'footballJeopardy',
        is_active: true,
        sort_order: 1,
        show_on_home: true,
        coin_reward: 100,
        xp_reward: 20,
        settings: {},
        created_at: '2026-03-15T00:00:00.000Z',
        updated_at: '2026-03-15T00:00:00.000Z',
      },
      {
        challenge_type: 'footballLogic',
        is_active: true,
        sort_order: 2,
        show_on_home: true,
        coin_reward: 100,
        xp_reward: 20,
        settings: {
          categoryIds: [],
          questionCount: 1,
          secondsPerQuestion: 30,
        },
        created_at: '2026-03-15T00:00:00.000Z',
        updated_at: '2026-03-15T00:00:00.000Z',
      },
    ]);
    listAvailableCategoriesByQuestionTypeMock.mockResolvedValue([]);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const result = await dailyChallengesService.listAdminConfigs();

    expect(result).toHaveLength(1);
    expect(result[0]?.challengeType).toBe('footballLogic');
    expect(listAvailableCategoriesByQuestionTypeMock).toHaveBeenCalledTimes(1);
    expect(listAvailableCategoriesByQuestionTypeMock).toHaveBeenCalledWith('football_logic');
  });

  it('builds a money drop session from published mcq questions', async () => {
    const categoryId = '11111111-1111-1111-1111-111111111111';
    getConfigMock.mockResolvedValue({
      challenge_type: 'moneyDrop',
      is_active: true,
      sort_order: 1,
      show_on_home: true,
      coin_reward: 100,
      xp_reward: 20,
      settings: {
        categoryIds: [categoryId],
        questionCount: 1,
        secondsPerQuestion: 30,
        startingMoney: 100000,
      },
      created_at: '2026-03-15T00:00:00.000Z',
      updated_at: '2026-03-15T00:00:00.000Z',
    });
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    listByIdsMock.mockResolvedValue([{ id: categoryId, is_active: true }]);
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([
      {
        id: 'q-1',
        category_id: categoryId,
        difficulty: 'easy',
        prompt: { en: 'Who won the 2010 World Cup?' },
        explanation: { en: 'Spain beat the Netherlands.' },
        category_name: { en: 'World Cup' },
        payload: {
          type: 'mcq_single',
          options: [
            { id: 'a', text: { en: 'Spain' }, is_correct: true },
            { id: 'b', text: { en: 'Germany' }, is_correct: false },
            { id: 'c', text: { en: 'Brazil' }, is_correct: false },
            { id: 'd', text: { en: 'France' }, is_correct: false },
          ],
        },
      },
    ]);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const result = await dailyChallengesService.getChallengeSession('user-1', 'moneyDrop');

    expect(result).toEqual({
      challengeType: 'moneyDrop',
      title: expect.any(String),
      description: expect.any(String),
      questionCount: 1,
      secondsPerQuestion: 30,
      startingMoney: 100000,
      personalBest: null,
      questions: [
        {
          id: 'q-1',
          category: 'World Cup',
          difficulty: 'easy',
          prompt: 'Who won the 2010 World Cup?',
          options: ['Spain', 'Germany', 'Brazil', 'France'],
          correctAnswerIndex: 0,
          clue: 'Spain beat the Netherlands.',
        },
      ],
    });
  });

  it('excludes image MCQs from money drop — their stem needs a photo the schema cannot carry', async () => {
    const categoryId = '11111111-1111-1111-1111-111111111111';
    getConfigMock.mockResolvedValue({
      challenge_type: 'moneyDrop',
      is_active: true,
      sort_order: 1,
      show_on_home: true,
      coin_reward: 100,
      xp_reward: 20,
      settings: {
        categoryIds: [categoryId],
        questionCount: 1,
        secondsPerQuestion: 30,
        startingMoney: 100000,
      },
      created_at: '2026-03-15T00:00:00.000Z',
      updated_at: '2026-03-15T00:00:00.000Z',
    });
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    listByIdsMock.mockResolvedValue([{ id: categoryId, is_active: true }]);
    const baseOptions = [
      { id: 'a', text: { en: 'Spain' }, is_correct: true },
      { id: 'b', text: { en: 'Germany' }, is_correct: false },
      { id: 'c', text: { en: 'Brazil' }, is_correct: false },
      { id: 'd', text: { en: 'France' }, is_correct: false },
    ];
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([
      {
        id: 'q-image',
        category_id: categoryId,
        difficulty: 'easy',
        prompt: { en: 'Which team is pictured lifting the cup?' },
        explanation: null,
        category_name: { en: 'World Cup' },
        payload: {
          type: 'mcq_single',
          options: baseOptions,
          image: { url: 'https://cdn.example/x.webp', width: 800, height: 600 },
        },
      },
      {
        id: 'q-plain',
        category_id: categoryId,
        difficulty: 'easy',
        prompt: { en: 'Who won the 2010 World Cup?' },
        explanation: null,
        category_name: { en: 'World Cup' },
        payload: { type: 'mcq_single', options: baseOptions },
      },
    ]);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const result = await dailyChallengesService.getChallengeSession('user-1', 'moneyDrop');

    expect(result.questions).toHaveLength(1);
    expect(result.questions[0].id).toBe('q-plain');
    // the exclusion must also reach SQL, before the sample limit is applied
    expect(listPublishedQuestionsByTypeAndCategoriesMock).toHaveBeenCalledWith(
      'mcq_single',
      [categoryId],
      expect.objectContaining({ excludeImagePayloads: true })
    );
  });

  it('falls back to legacy payload prompt when the row prompt is blank', async () => {
    const categoryId = '11111111-1111-1111-1111-111111111111';
    getConfigMock.mockResolvedValue({
      challenge_type: 'moneyDrop',
      is_active: true,
      sort_order: 1,
      show_on_home: true,
      coin_reward: 100,
      xp_reward: 20,
      settings: {
        categoryIds: [categoryId],
        questionCount: 1,
        secondsPerQuestion: 30,
        startingMoney: 100000,
      },
      created_at: '2026-03-15T00:00:00.000Z',
      updated_at: '2026-03-15T00:00:00.000Z',
    });
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    listByIdsMock.mockResolvedValue([{ id: categoryId, is_active: true }]);
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([
      {
        id: 'q-legacy',
        category_id: categoryId,
        difficulty: 'easy',
        prompt: null,
        explanation: null,
        category_name: { en: 'Serie A' },
        payload: {
          type: 'mcq_single',
          prompt: { en: 'What is AC Milan known as?' },
          options: [
            { id: 'a', text: { en: 'The Rossoneri' }, is_correct: true },
            { id: 'b', text: { en: 'The Gunners' }, is_correct: false },
            { id: 'c', text: { en: 'The Reds' }, is_correct: false },
            { id: 'd', text: { en: 'The Old Lady' }, is_correct: false },
          ],
        },
      },
    ]);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const result = await dailyChallengesService.getChallengeSession('user-1', 'moneyDrop');

    expect(result).toEqual(
      expect.objectContaining({
        questions: [
          expect.objectContaining({
            id: 'q-legacy',
            prompt: 'What is AC Milan known as?',
          }),
        ],
      })
    );
  });

  it('rejects session creation when the user already completed the challenge today', async () => {
    const categoryId = '11111111-1111-1111-1111-111111111111';
    getConfigMock.mockResolvedValue({
      challenge_type: 'moneyDrop',
      is_active: true,
      settings: {
        categoryIds: [categoryId],
        questionCount: 1,
        secondsPerQuestion: 30,
        startingMoney: 100000,
      },
    });
    getCompletionForUserOnDayMock.mockResolvedValue({
      challenge_type: 'moneyDrop',
      user_id: 'user-1',
    });

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');

    await expect(dailyChallengesService.getChallengeSession('user-1', 'moneyDrop')).rejects.toMatchObject({
      code: 'DAILY_CHALLENGE_ALREADY_COMPLETED',
      statusCode: 409,
    });
  });

  it('builds a true false session from available categories when config categoryIds is empty', async () => {
    getConfigMock.mockResolvedValue({
      challenge_type: 'trueFalse',
      is_active: true,
      sort_order: 2,
      show_on_home: true,
      coin_reward: 400,
      xp_reward: 100,
      settings: {
        categoryIds: [],
        questionCount: 2,
        secondsPerQuestion: 12,
      },
      created_at: '2026-03-15T00:00:00.000Z',
      updated_at: '2026-03-15T00:00:00.000Z',
    });
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([
      {
        id: 'cat-1-easy',
        category_id: '11111111-1111-1111-1111-111111111111',
        difficulty: 'easy',
        prompt: { en: 'Easy 1' },
        explanation: null,
        category_name: { en: 'Premier League' },
        payload: {
          type: 'true_false',
          options: [
            { id: 'true', text: { en: 'True' }, is_correct: true },
            { id: 'false', text: { en: 'False' }, is_correct: false },
          ],
        },
      },
      {
        id: 'cat-1-medium',
        category_id: '11111111-1111-1111-1111-111111111111',
        difficulty: 'medium',
        prompt: { en: 'Medium 1' },
        explanation: null,
        category_name: { en: 'Premier League' },
        payload: {
          type: 'true_false',
          options: [
            { id: 'true', text: { en: 'True' }, is_correct: false },
            { id: 'false', text: { en: 'False' }, is_correct: true },
          ],
        },
      },
      {
        id: 'cat-1-hard',
        category_id: '11111111-1111-1111-1111-111111111111',
        difficulty: 'hard',
        prompt: { en: 'Hard 1' },
        explanation: null,
        category_name: { en: 'Premier League' },
        payload: {
          type: 'true_false',
          options: [
            { id: 'true', text: { en: 'True' }, is_correct: true },
            { id: 'false', text: { en: 'False' }, is_correct: false },
          ],
        },
      },
      {
        id: 'cat-2-easy',
        category_id: '22222222-2222-2222-2222-222222222222',
        difficulty: 'easy',
        prompt: { en: 'Easy 2' },
        explanation: null,
        category_name: { en: 'La Liga' },
        payload: {
          type: 'true_false',
          options: [
            { id: 'true', text: { en: 'True' }, is_correct: false },
            { id: 'false', text: { en: 'False' }, is_correct: true },
          ],
        },
      },
      {
        id: 'cat-2-medium',
        category_id: '22222222-2222-2222-2222-222222222222',
        difficulty: 'medium',
        prompt: { en: 'Medium 2' },
        explanation: null,
        category_name: { en: 'La Liga' },
        payload: {
          type: 'true_false',
          options: [
            { id: 'true', text: { en: 'True' }, is_correct: true },
            { id: 'false', text: { en: 'False' }, is_correct: false },
          ],
        },
      },
      {
        id: 'cat-2-hard',
        category_id: '22222222-2222-2222-2222-222222222222',
        difficulty: 'hard',
        prompt: { en: 'Hard 2' },
        explanation: null,
        category_name: { en: 'La Liga' },
        payload: {
          type: 'true_false',
          options: [
            { id: 'true', text: { en: 'True' }, is_correct: false },
            { id: 'false', text: { en: 'False' }, is_correct: true },
          ],
        },
      },
      {
        id: 'cat-3-easy',
        category_id: '33333333-3333-3333-3333-333333333333',
        difficulty: 'easy',
        prompt: { en: 'Easy 3' },
        explanation: null,
        category_name: { en: 'Serie A' },
        payload: {
          type: 'true_false',
          options: [
            { id: 'true', text: { en: 'True' }, is_correct: true },
            { id: 'false', text: { en: 'False' }, is_correct: false },
          ],
        },
      },
      {
        id: 'cat-3-medium',
        category_id: '33333333-3333-3333-3333-333333333333',
        difficulty: 'medium',
        prompt: { en: 'Medium 3' },
        explanation: null,
        category_name: { en: 'Serie A' },
        payload: {
          type: 'true_false',
          options: [
            { id: 'true', text: { en: 'True' }, is_correct: false },
            { id: 'false', text: { en: 'False' }, is_correct: true },
          ],
        },
      },
      {
        id: 'cat-3-hard',
        category_id: '33333333-3333-3333-3333-333333333333',
        difficulty: 'hard',
        prompt: { en: 'Hard 3' },
        explanation: null,
        category_name: { en: 'Serie A' },
        payload: {
          type: 'true_false',
          options: [
            { id: 'true', text: { en: 'True' }, is_correct: true },
            { id: 'false', text: { en: 'False' }, is_correct: false },
          ],
        },
      },
    ]);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const session = await dailyChallengesService.getChallengeSession('user-1', 'trueFalse');

    expect(session.challengeType).toBe('trueFalse');
    expect(session.questionCount).toBe(2);
    expect(session.questions).toHaveLength(2);
    expect(session.questions[0]).toEqual(
      expect.objectContaining({
        trueLabel: expect.any(String),
        falseLabel: expect.any(String),
        correctAnswer: expect.any(Boolean),
      })
    );
  });

  it('uses plain string prompts for true false sessions instead of the fallback label', async () => {
    getConfigMock.mockResolvedValue({
      challenge_type: 'trueFalse',
      is_active: true,
      sort_order: 2,
      show_on_home: true,
      coin_reward: 400,
      xp_reward: 100,
      settings: {
        categoryIds: [],
        questionCount: 1,
        secondsPerQuestion: 12,
      },
      created_at: '2026-03-15T00:00:00.000Z',
      updated_at: '2026-03-15T00:00:00.000Z',
    });
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    countPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue(1);
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([
      {
        id: 'true-false-plain-prompt',
        category_id: '11111111-1111-1111-1111-111111111111',
        difficulty: 'easy',
        prompt: 'Paris Saint-Germain won the UEFA Champions League in 2025.',
        explanation: null,
        category_name: { en: 'True or False' },
        payload: {
          type: 'true_false',
          options: [
            { id: 'true', text: { en: 'True' }, is_correct: true },
            { id: 'false', text: { en: 'False' }, is_correct: false },
          ],
        },
      },
    ]);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const session = await dailyChallengesService.getChallengeSession('user-1', 'trueFalse');

    expect(session.questions).toHaveLength(1);
    expect(session.questions[0]?.prompt).toBe('Paris Saint-Germain won the UEFA Champions League in 2025.');
    expect(session.questions[0]?.prompt).not.toBe('Question');
  });

  it('unwraps stringified localized prompts for true false sessions', async () => {
    getConfigMock.mockResolvedValue({
      challenge_type: 'trueFalse',
      is_active: true,
      sort_order: 2,
      show_on_home: true,
      coin_reward: 400,
      xp_reward: 100,
      settings: {
        categoryIds: [],
        questionCount: 1,
        secondsPerQuestion: 12,
      },
      created_at: '2026-03-15T00:00:00.000Z',
      updated_at: '2026-03-15T00:00:00.000Z',
    });
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    countPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue(1);
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([
      {
        id: 'true-false-stringified-prompt',
        category_id: '11111111-1111-1111-1111-111111111111',
        difficulty: 'easy',
        prompt: JSON.stringify({
          en: 'Lionel Messi won the 2022 World Cup Golden Boot.',
          ka: 'ლიონელ მესიმ 2022 წლის მსოფლიო ჩემპიონატის ოქროს ბუცი მოიგო.',
        }),
        explanation: null,
        category_name: { en: 'True or False' },
        payload: {
          type: 'true_false',
          options: [
            { id: 'true', text: { en: 'True' }, is_correct: false },
            { id: 'false', text: { en: 'False' }, is_correct: true },
          ],
        },
      },
    ]);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const session = await dailyChallengesService.getChallengeSession('user-1', 'trueFalse', 'en');

    expect(session.questions).toHaveLength(1);
    expect(session.questions[0]?.prompt).toBe('Lionel Messi won the 2022 World Cup Golden Boot.');
  });

  it('builds a countdown session from uploaded countdown list content', async () => {
    getConfigMock.mockResolvedValue({
      challenge_type: 'countdown',
      is_active: true,
      settings: {
        categoryIds: [],
        roundCount: 1,
        secondsPerRound: 45,
      },
    });
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([
      {
        id: 'countdown-1',
        category_id: '11111111-1111-1111-1111-111111111111',
        difficulty: 'easy',
        prompt: { en: 'Name Ballon d’Or winners' },
        explanation: null,
        category_name: { en: 'Awards' },
        payload: {
          type: 'countdown_list',
          prompt: { en: 'Ballon d’Or winners' },
          answer_groups: [
            {
              id: 'messi',
              display: { en: 'Lionel Messi' },
              accepted_answers: ['Lionel Messi', 'Messi'],
            },
          ],
        },
      },
    ]);

    getBestCompletionScoreBeforeDayMock.mockResolvedValue(12);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const session = await dailyChallengesService.getChallengeSession('user-1', 'countdown');

    expect(getBestCompletionScoreBeforeDayMock).toHaveBeenCalledWith('user-1', 'countdown', expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/));
    expect(session).toEqual(
      expect.objectContaining({
        challengeType: 'countdown',
        roundCount: 1,
        secondsPerRound: 45,
        // The most answers found on an earlier day: the result screen's personal best.
        personalBest: 12,
        rounds: [
          expect.objectContaining({
            id: 'countdown-1',
            prompt: 'Ballon d’Or winners',
            answerGroups: [
              {
                id: 'messi',
                display: 'Lionel Messi',
                acceptedAnswers: ['Lionel Messi', 'Messi'],
              },
            ],
          }),
        ],
      })
    );
  });

  it('builds a clues session from uploaded clue chain content', async () => {
    getConfigMock.mockResolvedValue({
      challenge_type: 'clues',
      is_active: true,
      settings: {
        categoryIds: [],
        questionCount: 1,
        secondsPerClueStep: 10,
      },
    });
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([
      {
        id: 'clue-1',
        category_id: '11111111-1111-1111-1111-111111111111',
        difficulty: 'medium',
        prompt: { en: 'Guess the player' },
        explanation: null,
        category_name: { en: 'Players' },
        payload: {
          type: 'clue_chain',
          display_answer: { en: 'Petr Cech' },
          accepted_answers: ['Petr Cech', 'Cech'],
          clues: [
            { type: 'text', content: { en: 'Protective headgear' } },
            { type: 'text', content: { en: 'Drummer' } },
          ],
        },
      },
    ]);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const session = await dailyChallengesService.getChallengeSession('user-1', 'clues');

    expect(session).toEqual(
      expect.objectContaining({
        challengeType: 'clues',
        questionCount: 1,
        secondsPerClueStep: 10,
        questions: [
          expect.objectContaining({
            displayAnswer: 'Petr Cech',
            acceptedAnswers: ['Petr Cech', 'Cech'],
            clues: [
              { type: 'text', content: 'Protective headgear' },
              { type: 'text', content: 'Drummer' },
            ],
          }),
        ],
      })
    );
  });

  it('builds a put in order session from uploaded ordering content', async () => {
    getConfigMock.mockResolvedValue({
      challenge_type: 'putInOrder',
      is_active: true,
      settings: {
        categoryIds: [],
        roundCount: 1,
        itemsPerRound: 3,
      },
    });
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([
      {
        id: 'order-1',
        category_id: '11111111-1111-1111-1111-111111111111',
        difficulty: 'hard',
        prompt: { en: 'Order by transfer year' },
        explanation: null,
        category_name: { en: 'Transfers' },
        payload: {
          type: 'put_in_order',
          prompt: { en: 'Order by transfer year' },
          direction: 'asc',
          items: [
            { id: 'ronaldo', label: { en: 'Ronaldo to Real Madrid' }, details: null, emoji: null, sort_value: 2009 },
            { id: 'neymar', label: { en: 'Neymar to PSG' }, details: null, emoji: null, sort_value: 2017 },
            { id: 'mbappe', label: { en: 'Mbappe to Real Madrid' }, details: null, emoji: null, sort_value: 2024 },
          ],
        },
      },
    ]);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const session = await dailyChallengesService.getChallengeSession('user-1', 'putInOrder');

    expect(session.challengeType).toBe('putInOrder');
    expect(session.rounds).toHaveLength(1);
    expect(session.rounds[0]).toEqual(
      expect.objectContaining({
        id: 'order-1',
        prompt: 'Order by transfer year',
        direction: 'asc',
        items: expect.arrayContaining([
          expect.objectContaining({ id: 'ronaldo', label: 'Ronaldo to Real Madrid', sortValue: 2009 }),
          expect.objectContaining({ id: 'neymar', label: 'Neymar to PSG', sortValue: 2017 }),
          expect.objectContaining({ id: 'mbappe', label: 'Mbappe to Real Madrid', sortValue: 2024 }),
        ]),
      })
    );
  });

  it('builds an imposter session from uploaded multi-select content', async () => {
    getConfigMock.mockResolvedValue({
      challenge_type: 'imposter',
      is_active: true,
      settings: {
        categoryIds: [],
        questionCount: 1,
        secondsPerQuestion: 20,
      },
    });
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([
      {
        id: 'imposter-1',
        category_id: '11111111-1111-1111-1111-111111111111',
        difficulty: 'medium',
        prompt: { en: "Which players have won the Ballon d'Or?" },
        explanation: null,
        category_name: { en: 'Awards' },
        payload: {
          type: 'imposter_multi_select',
          options: [
            { id: 'messi', text: { en: 'Lionel Messi' }, is_correct: true },
            { id: 'ronaldo', text: { en: 'Cristiano Ronaldo' }, is_correct: true },
            { id: 'xavi', text: { en: 'Xavi Hernandez' }, is_correct: false },
            { id: 'henry', text: { en: 'Thierry Henry' }, is_correct: false },
          ],
        },
      },
    ]);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const session = await dailyChallengesService.getChallengeSession('user-1', 'imposter');

    expect(session).toEqual(
      expect.objectContaining({
        challengeType: 'imposter',
        questions: [
          expect.objectContaining({
            prompt: "Which players have won the Ballon d'Or?",
            options: [
              { id: 'messi', text: 'Lionel Messi' },
              { id: 'ronaldo', text: 'Cristiano Ronaldo' },
              { id: 'xavi', text: 'Xavi Hernandez' },
              { id: 'henry', text: 'Thierry Henry' },
            ],
            correctOptionIds: ['messi', 'ronaldo'],
          }),
        ],
      })
    );
  });

  it('builds a career path session from uploaded club path content', async () => {
    getConfigMock.mockResolvedValue({
      challenge_type: 'careerPath',
      is_active: true,
      settings: {
        categoryIds: [],
        questionCount: 1,
        secondsPerQuestion: 25,
      },
    });
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([
      {
        id: 'career-1',
        category_id: '11111111-1111-1111-1111-111111111111',
        difficulty: 'easy',
        prompt: { en: 'Who followed this path?' },
        explanation: null,
        category_name: { en: 'Careers' },
        payload: {
          type: 'career_path',
          clubs: [{ en: 'Birmingham City' }, { en: 'Borussia Dortmund' }, { en: 'Real Madrid' }],
          display_answer: { en: 'Jude Bellingham' },
          accepted_answers: ['Jude Bellingham', 'Bellingham'],
        },
      },
    ]);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const session = await dailyChallengesService.getChallengeSession('user-1', 'careerPath');

    expect(session).toEqual(
      expect.objectContaining({
        challengeType: 'careerPath',
        questions: [
          expect.objectContaining({
            clubs: ['Birmingham City', 'Borussia Dortmund', 'Real Madrid'],
            displayAnswer: 'Jude Bellingham',
            acceptedAnswers: ['Jude Bellingham', 'Bellingham'],
          }),
        ],
      })
    );
  });

  const careerPathRow = (id: string, displayAnswer: Record<string, string>, acceptedAnswers: string[]) => ({
    id,
    category_id: '11111111-1111-1111-1111-111111111111',
    difficulty: 'easy',
    prompt: { en: 'Who followed this path?' },
    explanation: null,
    category_name: { en: 'Careers' },
    payload: {
      type: 'career_path',
      clubs: [{ en: 'Club A' }, { en: 'Club B' }],
      display_answer: displayAnswer,
      accepted_answers: acceptedAnswers,
    },
  });

  const careerPathConfig = (questionCount: number) => ({
    challenge_type: 'careerPath',
    is_active: true,
    settings: {
      categoryIds: [],
      questionCount,
      secondsPerQuestion: 25,
    },
  });

  it('accepts localized display answers even when accepted_answers omit them', async () => {
    getConfigMock.mockResolvedValue(careerPathConfig(1));
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([
      careerPathRow(
        'career-larsson',
        { en: 'Henrik Larsson', ka: 'ჰენრიკ ლარსონი' },
        ['Henrik Larsson', 'Larsson']
      ),
    ]);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const session = await dailyChallengesService.getChallengeSession('user-1', 'careerPath');

    expect(session).toEqual(
      expect.objectContaining({
        questions: [
          expect.objectContaining({
            acceptedAnswers: ['Henrik Larsson', 'Larsson', 'ჰენრიკ ლარსონი'],
          }),
        ],
      })
    );
  });

  it('merges localized countdown group displays into accepted answers', async () => {
    getConfigMock.mockResolvedValue({
      challenge_type: 'countdown',
      is_active: true,
      settings: {
        categoryIds: [],
        roundCount: 1,
        secondsPerRound: 45,
      },
    });
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([
      {
        id: 'countdown-1',
        category_id: '11111111-1111-1111-1111-111111111111',
        difficulty: 'easy',
        prompt: { en: 'Name Ballon d’Or winners' },
        explanation: null,
        category_name: { en: 'Awards' },
        payload: {
          type: 'countdown_list',
          prompt: { en: 'Ballon d’Or winners' },
          answer_groups: [
            {
              id: 'messi',
              display: { en: 'Lionel Messi', ka: 'ლიონელ მესი' },
              accepted_answers: ['Lionel Messi', 'Messi'],
            },
          ],
        },
      },
    ]);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const session = await dailyChallengesService.getChallengeSession('user-1', 'countdown');

    expect(session).toEqual(
      expect.objectContaining({
        rounds: [
          expect.objectContaining({
            answerGroups: [
              expect.objectContaining({
                acceptedAnswers: ['Lionel Messi', 'Messi', 'ლიონელ მესი'],
              }),
            ],
          }),
        ],
      })
    );
  });

  it('avoids serving two questions with the same answer in one session', async () => {
    getConfigMock.mockResolvedValue(careerPathConfig(2));
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([
      careerPathRow('career-ronaldo-a', { en: 'Ronaldo Nazário' }, ['Ronaldo']),
      careerPathRow('career-ronaldo-b', { en: 'Ronaldo Nazario' }, ['Ronaldo']),
      careerPathRow('career-zidane', { en: 'Zinedine Zidane' }, ['Zidane']),
    ]);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const session = await dailyChallengesService.getChallengeSession('user-1', 'careerPath') as {
      questions: Array<{ id: string }>;
    };

    const ids = session.questions.map((question) => question.id);
    expect(ids).toHaveLength(2);
    expect(ids).toContain('career-zidane');
    expect(ids.filter((id) => id.startsWith('career-ronaldo'))).toHaveLength(1);
  });

  it('prefers questions the user has not been served recently and records the serve', async () => {
    getConfigMock.mockResolvedValue(careerPathConfig(1));
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    listRecentlyServedQuestionsMock.mockResolvedValue([{ question_id: 'career-seen', answer_keys: ['thierry henry'] }]);
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([
      careerPathRow('career-seen', { en: 'Thierry Henry' }, ['Henry']),
      careerPathRow('career-fresh', { en: 'Hernán Crespo' }, ['Crespo']),
    ]);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const session = await dailyChallengesService.getChallengeSession('user-1', 'careerPath') as {
      questions: Array<{ id: string }>;
    };

    expect(session.questions.map((question) => question.id)).toEqual(['career-fresh']);
    expect(recordServedQuestionsMock).toHaveBeenCalledWith('user-1', [{ id: 'career-fresh', answerKeys: ['hernan crespo'] }]);
  });

  it('deprioritizes a recently served ANSWER even under a different question id', async () => {
    getConfigMock.mockResolvedValue(careerPathConfig(1));
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    listRecentlyServedQuestionsMock.mockResolvedValue([
      { question_id: 'career-zidane-old', answer_keys: ['zinedine zidane', 'ზინედინ ზიდანი'] },
    ]);
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([
      careerPathRow('career-zidane-new', { en: 'Zinedine Zidane' }, ['Zidane']),
      careerPathRow('career-crespo', { en: 'Hernán Crespo' }, ['Crespo']),
    ]);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const session = await dailyChallengesService.getChallengeSession('user-1', 'careerPath') as {
      questions: Array<{ id: string }>;
    };

    expect(session.questions.map((question) => question.id)).toEqual(['career-crespo']);
  });

  it('matches served answers across differing locale coverage', async () => {
    getConfigMock.mockResolvedValue(careerPathConfig(1));
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    listRecentlyServedQuestionsMock.mockResolvedValue([
      { question_id: 'career-zidane-old', answer_keys: ['zinedine zidane', 'ზინედინ ზიდანი'] },
    ]);
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([
      careerPathRow('career-zidane-ka-only', { ka: 'ზინედინ ზიდანი' }, ['Zidane']),
      careerPathRow('career-crespo', { en: 'Hernán Crespo' }, ['Crespo']),
    ]);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const session = await dailyChallengesService.getChallengeSession('user-1', 'careerPath') as {
      questions: Array<{ id: string }>;
    };

    expect(session.questions.map((question) => question.id)).toEqual(['career-crespo']);
  });

  it('still serves recently seen questions when the pool has nothing fresh', async () => {
    getConfigMock.mockResolvedValue(careerPathConfig(1));
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    listRecentlyServedQuestionsMock.mockResolvedValue([{ question_id: 'career-seen', answer_keys: ['thierry henry'] }]);
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([
      careerPathRow('career-seen', { en: 'Thierry Henry' }, ['Henry']),
    ]);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const session = await dailyChallengesService.getChallengeSession('user-1', 'careerPath') as {
      questions: Array<{ id: string }>;
    };

    expect(session.questions.map((question) => question.id)).toEqual(['career-seen']);
  });

  it('builds a high low session from uploaded matchup content', async () => {
    getConfigMock.mockResolvedValue({
      challenge_type: 'highLow',
      is_active: true,
      settings: {
        categoryIds: [],
        roundCount: 1,
        secondsPerRound: 30,
      },
    });
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([
      {
        id: 'high-low-1',
        category_id: '11111111-1111-1111-1111-111111111111',
        difficulty: 'medium',
        prompt: { en: 'Who has more Premier League goals?' },
        explanation: null,
        category_name: { en: 'Premier League' },
        payload: {
          type: 'high_low',
          stat_label: { en: 'All-time Premier League goals' },
          matchups: [
            {
              id: 'owen-v-rvp',
              left_name: { en: 'Michael Owen' },
              left_value: 150,
              right_name: { en: 'Robin van Persie' },
              right_value: 144,
            },
          ],
        },
      },
    ]);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const session = await dailyChallengesService.getChallengeSession('user-1', 'highLow');

    expect(session).toEqual(
      expect.objectContaining({
        challengeType: 'highLow',
        rounds: [
          expect.objectContaining({
            statLabel: 'All-time Premier League goals',
            matchups: [
              {
                id: 'owen-v-rvp',
                leftName: 'Michael Owen',
                leftValue: 150,
                rightName: 'Robin van Persie',
                rightValue: 144,
              },
            ],
          }),
        ],
      })
    );
  });

  it('builds a football logic session from uploaded image clue content', async () => {
    getConfigMock.mockResolvedValue({
      challenge_type: 'footballLogic',
      is_active: true,
      settings: {
        categoryIds: [],
        questionCount: 1,
        secondsPerQuestion: 30,
      },
    });
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([
      {
        id: 'logic-1',
        category_id: '11111111-1111-1111-1111-111111111111',
        difficulty: 'hard',
        prompt: { en: 'Decode the player' },
        explanation: { en: 'Five goals in nine minutes.' },
        category_name: { en: 'Logic' },
        payload: {
          type: 'football_logic',
          image_a_url: 'https://cdn.example.com/stopwatch.png',
          image_b_url: 'https://cdn.example.com/five.png',
          display_answer: { en: 'Robert Lewandowski' },
          accepted_answers: ['Robert Lewandowski', 'Lewandowski'],
          prompt: { en: 'Who is this?' },
          explanation: { en: 'Bundesliga record: five goals in nine minutes.' },
        },
      },
    ]);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const session = await dailyChallengesService.getChallengeSession('user-1', 'footballLogic');

    expect(session).toEqual(
      expect.objectContaining({
        challengeType: 'footballLogic',
        questions: [
          expect.objectContaining({
            prompt: 'Decode the player',
            imageAUrl: 'https://cdn.example.com/stopwatch.png',
            imageBUrl: 'https://cdn.example.com/five.png',
            displayAnswer: 'Robert Lewandowski',
            acceptedAnswers: ['Robert Lewandowski', 'Lewandowski'],
            explanation: 'Bundesliga record: five goals in nine minutes.',
          }),
        ],
      })
    );
  });

  it.each([
    ['trueFalse', 3, 600],
    ['countdown', 3, 225],
    ['imposter', 3, 1500],
    ['careerPath', 3, 900],
    ['highLow', 3, 1200],
    ['clues', 3, 60],
    ['putInOrder', 3, 60],
    ['footballLogic', 3, 60],
    ['moneyDrop', 900, 900],
    ['moneyDrop', 1800, 1500], // leftover budget capped at 1500
  ] as const)(
    'pays the per-game multiplier: %s with score %d awards %d coins',
    async (challengeType, score, expectedCoins) => {
      getConfigMock.mockResolvedValue({
        challenge_type: challengeType,
        is_active: true,
        coin_reward: 999,
        xp_reward: 15,
        settings: defaultSettingsFor(challengeType),
      });
      getCompletionForUserOnDayMock.mockResolvedValue(null);
      createCompletionMock.mockResolvedValue({ id: 'completion-1' });
      addCoinsMock.mockResolvedValue({ coins: 1, tickets: 1 });
      grantXpMock.mockResolvedValue({ awarded: true, totalXp: 215 });

      const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
      const result = await dailyChallengesService.completeChallenge('user-1', challengeType, score);

      expect(addCoinsMock).toHaveBeenCalledWith('user-1', expectedCoins);
      expect(result.coinsAwarded).toBe(expectedCoins);
    }
  );

  it('completes a non-money-drop challenge once and awards the per-game coin multiplier', async () => {
    getConfigMock.mockResolvedValue({
      challenge_type: 'countdown',
      is_active: true,
      coin_reward: 999,
      xp_reward: 15,
        settings: defaultSettingsFor('countdown'),
      });
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    createCompletionMock.mockResolvedValue({
      id: 'completion-1',
    });
    addCoinsMock.mockResolvedValue({
      coins: 1080,
      tickets: 10,
    });
    grantXpMock.mockResolvedValue({
      awarded: true,
      totalXp: 215,
    });

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const result = await dailyChallengesService.completeChallenge('user-1', 'countdown', 4);

    expect(runInTransactionMock).toHaveBeenCalled();
    expect(createCompletionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        challengeType: 'countdown',
        score: 4,
        coinsAwarded: 300,
        xpAwarded: 15,
      })
    );
    expect(addCoinsMock).toHaveBeenCalledWith('user-1', 300);
    expect(grantXpMock).toHaveBeenCalledWith({
      userId: 'user-1',
      sourceType: 'daily_challenge_completion',
      sourceKey: expect.stringMatching(/^countdown:\d{4}-\d{2}-\d{2}$/),
      xpDelta: 15,
      metadata: {
        challengeType: 'countdown',
        challengeDay: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      },
    });
    expect(result).toEqual({
      challengeType: 'countdown',
      completedToday: true,
      coinsAwarded: 300,
      streakBonusAwarded: 0,
      dailyStreakDays: 1,
      nextStreakBonusCoins: 0,
      xpAwarded: 15,
      wallet: {
        coins: 1080,
        tickets: 10,
      },
    });
  });

  it('uses UTC midnight as the daily completion boundary', async () => {
    getConfigMock.mockResolvedValue({
      challenge_type: 'countdown',
      is_active: true,
      coin_reward: 20,
      xp_reward: 15,
        settings: defaultSettingsFor('countdown'),
      });
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    createCompletionMock.mockResolvedValue({
      id: 'completion-1',
    });
    addCoinsMock.mockResolvedValue({
      coins: 1080,
      tickets: 10,
    });
    grantXpMock.mockResolvedValue({
      awarded: true,
      totalXp: 215,
    });

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');

    vi.useFakeTimers();
    try {
      for (const [instant, expectedDay] of [
        ['2026-07-01T23:59:00.000Z', '2026-07-01'],
        ['2026-07-02T00:00:00.000Z', '2026-07-02'],
        ['2026-07-01T20:30:00.000Z', '2026-07-01'],
      ] as const) {
        vi.setSystemTime(new Date(instant));
        await dailyChallengesService.completeChallenge('user-1', 'countdown', 1);
        expect(createCompletionMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            challengeDay: expectedDay,
          })
        );
        expect(grantXpMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            sourceKey: `countdown:${expectedDay}`,
            metadata: expect.objectContaining({
              challengeDay: expectedDay,
            }),
          })
        );

        createCompletionMock.mockClear();
        grantXpMock.mockClear();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('awards money drop leftover coins capped at 1500', async () => {
    getConfigMock.mockResolvedValue({
      challenge_type: 'moneyDrop',
      is_active: true,
      coin_reward: 500,
      xp_reward: 20,
        settings: defaultSettingsFor('moneyDrop'),
      });
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    createCompletionMock.mockResolvedValue({
      id: 'completion-1',
    });
    addCoinsMock.mockResolvedValue({
      coins: 2500,
      tickets: 10,
    });
    grantXpMock.mockResolvedValue({
      awarded: true,
      totalXp: 220,
    });

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const result = await dailyChallengesService.completeChallenge('user-1', 'moneyDrop', 1800);

    expect(createCompletionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        challengeType: 'moneyDrop',
        score: 1800,
        coinsAwarded: 1500,
      })
    );
    expect(addCoinsMock).toHaveBeenCalledWith('user-1', 1500);
    expect(result.coinsAwarded).toBe(1500);
  });

  it('returns already completed if completion insert hits the unique constraint', async () => {
    getConfigMock.mockResolvedValue({
      challenge_type: 'countdown',
      is_active: true,
      coin_reward: 80,
      xp_reward: 15,
        settings: defaultSettingsFor('countdown'),
      });
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    createCompletionMock.mockRejectedValue({ code: '23505' });

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');

    await expect(dailyChallengesService.completeChallenge('user-1', 'countdown', 500)).rejects.toMatchObject({
      code: 'DAILY_CHALLENGE_ALREADY_COMPLETED',
      statusCode: 409,
    });
  });

  it('filters out unusable money drop questions', async () => {
    const categoryId = '11111111-1111-1111-1111-111111111111';
    getConfigMock.mockResolvedValue({
      challenge_type: 'moneyDrop',
      is_active: true,
      sort_order: 1,
      show_on_home: true,
      coin_reward: 100,
      xp_reward: 20,
      settings: {
        categoryIds: [categoryId],
        questionCount: 1,
        secondsPerQuestion: 30,
        startingMoney: 100000,
      },
      created_at: '2026-03-15T00:00:00.000Z',
      updated_at: '2026-03-15T00:00:00.000Z',
    });
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    listByIdsMock.mockResolvedValue([{ id: categoryId, is_active: true }]);
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([
      {
        id: 'q-bad',
        category_id: categoryId,
        difficulty: 'easy',
        prompt: null,
        explanation: null,
        category_name: { en: 'Serie A' },
        payload: {
          type: 'mcq_single',
          options: [
            { id: 'a', text: { en: 'A' }, is_correct: true },
            { id: 'b', text: { en: 'B' }, is_correct: false },
            { id: 'c', text: { en: 'C' }, is_correct: false },
            { id: 'd', text: { en: 'D' }, is_correct: false },
          ],
        },
      },
      {
        id: 'q-good',
        category_id: categoryId,
        difficulty: 'easy',
        prompt: { en: 'Which city is AC Milan based in?' },
        explanation: null,
        category_name: { en: 'Serie A' },
        payload: {
          type: 'mcq_single',
          options: [
            { id: 'a', text: { en: 'Turin' }, is_correct: false },
            { id: 'b', text: { en: 'Milan' }, is_correct: true },
            { id: 'c', text: { en: 'Rome' }, is_correct: false },
            { id: 'd', text: { en: 'Naples' }, is_correct: false },
          ],
        },
      },
    ]);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const session = await dailyChallengesService.getChallengeSession('user-1', 'moneyDrop');

    expect(session.questions).toHaveLength(1);
    expect(session.questions[0]?.id).toBe('q-good');
  });

  it('allows dev reset only for admins', async () => {
    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');

    expect(() => dailyChallengesService.assertDevResetAllowed('admin')).not.toThrow();
    expect(() => dailyChallengesService.assertDevResetAllowed('user')).toThrow();
  });

  it('projects the current completion into a server-owned Daily streak preview', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const previous = (days: number) => {
      const date = new Date(`${today}T00:00:00.000Z`);
      date.setUTCDate(date.getUTCDate() - days);
      return date.toISOString().slice(0, 10);
    };
    listDistinctCompletionDaysMock.mockResolvedValue([previous(1), previous(2)]);
    getPendingReminderMock.mockResolvedValue({ remind_at: '2026-08-25T10:00:00.000Z' });

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const result = await dailyChallengesService.getComebackState('user-1');

    expect(result).toMatchObject({
      projectedStreakDays: 3,
      tomorrowBonusCoins: 0,
      rewardEnabled: false,
      remindersEnabled: false,
      reminderScheduled: true,
    });
  });

  it('can cancel a pending comeback reminder even while delivery is disabled', async () => {
    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    await expect(dailyChallengesService.setComebackReminder('user-1', false)).resolves.toEqual({
      enabled: false,
      reminderAt: null,
    });
    expect(cancelReminderMock).toHaveBeenCalledWith('user-1');
  });

  it('resets today completion for the dev user flow', async () => {
    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');

    const resetResult = await dailyChallengesService.resetChallengeForToday('user-1', 'moneyDrop');
    expect(deleteCompletionForUserOnDayMock).toHaveBeenCalledWith(
      'user-1',
      'moneyDrop',
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/)
    );
    expect(resetResult).toEqual({
      challengeType: 'moneyDrop',
      reset: true,
    });
  });
});

describe('dailyChallengesService completion score cap', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runInTransactionMock.mockImplementation(async (callback: (txRepo: unknown) => Promise<unknown>) =>
      callback({
        getCompletionForUserOnDay: (...args: unknown[]) => getCompletionForUserOnDayMock(...args),
        createCompletion: (...args: unknown[]) => createCompletionMock(...args),
        addCoins: (...args: unknown[]) => addCoinsMock(...args),
        grantXp: (...args: unknown[]) => grantXpMock(...args),
        listDistinctCompletionDays: (...args: unknown[]) => listDistinctCompletionDaysMock(...args),
        createStreakBonusAward: (...args: unknown[]) => createStreakBonusAwardMock(...args),
      })
    );
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    listDistinctCompletionDaysMock.mockResolvedValue([]);
    createCompletionMock.mockResolvedValue({ id: 'completion-1' });
    addCoinsMock.mockResolvedValue({ coins: 1, tickets: 1 });
    grantXpMock.mockResolvedValue({ awarded: true, totalXp: 215 });
  });

  it.each([
    // [type, settings, claimed score, recorded score, coins]
    ['imposter', { categoryIds: [], questionCount: 10, secondsPerQuestion: 20 }, 1_000_000, 10, 5000],
    ['trueFalse', { categoryIds: [], questionCount: 8, secondsPerQuestion: 20 }, 50, 8, 1600],
    ['careerPath', { categoryIds: [], questionCount: 5, secondsPerQuestion: 20 }, 3, 3, 900],
    ['clues', { categoryIds: [], questionCount: 5, secondsPerClueStep: 10 }, 9999, 500, 10000],
    ['putInOrder', { categoryIds: [], roundCount: 4, itemsPerRound: 5 }, 900, 400, 8000],
    // the client plays exactly 2 countdown rounds, so a 3-round config still caps at 2 × 25
    ['countdown', { categoryIds: [], roundCount: 3, secondsPerRound: 60 }, 500, 50, 3750],
    // one point per round cleared
    ['highLow', { categoryIds: [], roundCount: 2, secondsPerRound: 60 }, 500, 2, 800],
    // boundaries: exact max passes untouched, max + 1 is clamped
    ['imposter', { categoryIds: [], questionCount: 10, secondsPerQuestion: 20 }, 10, 10, 5000],
    ['imposter', { categoryIds: [], questionCount: 10, secondsPerQuestion: 20 }, 11, 10, 5000],
    ['moneyDrop', { categoryIds: [], questionCount: 10, secondsPerQuestion: 20, startingMoney: 1200 }, 1200, 1200, 1200],
    ['moneyDrop', { categoryIds: [], questionCount: 10, secondsPerQuestion: 20, startingMoney: 1200 }, 1201, 1200, 1200],
    ['moneyDrop', { categoryIds: [], questionCount: 10, secondsPerQuestion: 20, startingMoney: 1200 }, 5000, 1200, 1200],
    ['footballLogic', { categoryIds: [], questionCount: 6, secondsPerQuestion: 20 }, -4, 0, 0],
  ] as const)(
    'clamps %s to what its settings allow (claimed %d → recorded %d, %d coins)',
    async (challengeType, settings, claimed, recorded, coins) => {
      getConfigMock.mockResolvedValue({ challenge_type: challengeType, is_active: true, coin_reward: 1, xp_reward: 15, settings });

      const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
      const result = await dailyChallengesService.completeChallenge('user-1', challengeType, claimed);

      expect(createCompletionMock).toHaveBeenCalledWith(expect.objectContaining({ score: recorded, coinsAwarded: coins }));
      expect(result.coinsAwarded).toBe(coins);
    }
  );

  it('fails closed when settings are missing or invalid — no session could have been issued', async () => {
    getConfigMock.mockResolvedValue({ challenge_type: 'imposter', is_active: true, coin_reward: 1, xp_reward: 15,
      });

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    await expect(dailyChallengesService.completeChallenge('user-1', 'imposter', 1_000_000)).rejects.toThrow(/Invalid daily challenge settings/);
    expect(createCompletionMock).not.toHaveBeenCalled();
    expect(addCoinsMock).not.toHaveBeenCalled();
  });
});

const CARD_A = '11111111-1111-4111-8111-111111111111';
const CARD_B = '22222222-2222-4222-8222-222222222222';
const CARD_C = '33333333-3333-4333-8333-333333333333';
function fifaCardRow(id: string, name: string, overall: number) {
  return {
    id, source_key: `sofifa:fc24:${name}`, edition: 'FC24', edition_label: 'FC 24', name, name_ka: null,
    accepted: [name, name.split(' ').at(-1)!], overall, position: 'ST', nation: 'Norway', nation_code: 'no',
    league: 'Premier League', club: 'Manchester City', pac: 89, sho: 91, pas: 66, dri: 80, def: 45, phy: 88,
    photo_id: 239085, photo_ver: '24', face_source: 'own', difficulty: 'easy', is_active: true,
  };
}
const FIFA_CONFIG = {
  challenge_type: 'fifaCards', is_active: true, coin_reward: 100, xp_reward: 40,
  settings: { challengeType: 'fifaCards', categoryIds: [], cardCount: 2 },
};

describe('dailyChallengesService fifaCards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listRecentlyServedQuestionsMock.mockResolvedValue([]);
    getConfigMock.mockResolvedValue(FIFA_CONFIG);
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    listDistinctCompletionDaysMock.mockResolvedValue([]);
    createCompletionMock.mockResolvedValue({ id: 'completion-1' });
    addCoinsMock.mockResolvedValue({ coins: 1, tickets: 1 });
    grantXpMock.mockResolvedValue({ awarded: true, totalXp: 215 });
    createCardOutcomesMock.mockResolvedValue(undefined);
    runInTransactionMock.mockImplementation(async (callback: (txRepo: unknown) => Promise<unknown>) =>
      callback({
        getCompletionForUserOnDay: (...args: unknown[]) => getCompletionForUserOnDayMock(...args),
        createCompletion: (...args: unknown[]) => createCompletionMock(...args),
        addCoins: (...args: unknown[]) => addCoinsMock(...args),
        grantXp: (...args: unknown[]) => grantXpMock(...args),
        listDistinctCompletionDays: (...args: unknown[]) => listDistinctCompletionDaysMock(...args),
        createStreakBonusAward: (...args: unknown[]) => createStreakBonusAwardMock(...args),
        createCardOutcomes: (...args: unknown[]) => createCardOutcomesMock(...args),
      })
    );
  });

  it("materialises the day's set on first request and serves it in stored order", async () => {
    getDailyFifaCardSetMock.mockResolvedValue(null);
    allocateDailyFifaCardSetMock.mockResolvedValue({ challenge_day: '2026-09-02', card_ids: [CARD_B, CARD_A] });
    listFifaCardsByIdsMock.mockResolvedValue([fifaCardRow(CARD_A, 'Erling Haaland', 91), fifaCardRow(CARD_B, 'Kevin De Bruyne', 91)]);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const session = await dailyChallengesService.getChallengeSession('user-1', 'fifaCards', 'en');

    expect(allocateDailyFifaCardSetMock).toHaveBeenCalledWith(expect.any(String), 2, expect.any(String));
    expect(session.challengeType).toBe('fifaCards');
    if (session.challengeType !== 'fifaCards') throw new Error('unreachable');
    expect(session.cards.map((card) => card.id)).toEqual([CARD_B, CARD_A]);
    expect(session.pointsPerSolve).toBe(10);
    expect(session.cards[0].acceptedAnswers).toEqual(['Kevin De Bruyne', 'Bruyne']);
    // faces are served from our own storage bucket by convention
    expect(session.cards[0].faceUrl).toMatch(/\/imgs\/fifa-faces\/239085_24\.webp$/);
  });

  it('reuses an existing set without picking new cards', async () => {
    getDailyFifaCardSetMock.mockResolvedValue({ challenge_day: '2026-09-02', card_ids: [CARD_A] });
    listFifaCardsByIdsMock.mockResolvedValue([fifaCardRow(CARD_A, 'Erling Haaland', 91)]);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const session = await dailyChallengesService.getChallengeSession('user-1', 'fifaCards', 'en');

    expect(allocateDailyFifaCardSetMock).not.toHaveBeenCalled();
    if (session.challengeType !== 'fifaCards') throw new Error('unreachable');
    expect(session.cards).toHaveLength(1);
  });

  it('refuses to serve a stored set with dangling or duplicate ids', async () => {
    getDailyFifaCardSetMock.mockResolvedValue({ challenge_day: '2026-09-02', card_ids: [CARD_A, CARD_C] });
    listFifaCardsByIdsMock.mockResolvedValue([fifaCardRow(CARD_A, 'Erling Haaland', 91)]);
    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    await expect(dailyChallengesService.getChallengeSession('user-1', 'fifaCards', 'en')).rejects.toMatchObject({ statusCode: 404 });
  });

  it('fails clearly when the pool is empty', async () => {
    getDailyFifaCardSetMock.mockResolvedValue(null);
    allocateDailyFifaCardSetMock.mockResolvedValue({ challenge_day: '2026-09-02', card_ids: [] });

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    await expect(dailyChallengesService.getChallengeSession('user-1', 'fifaCards', 'en')).rejects.toMatchObject({ statusCode: 404 });
  });

  it("records validated outcomes and caps the score at the solves' worth", async () => {
    getDailyFifaCardSetMock.mockResolvedValue({ challenge_day: '2026-09-02', card_ids: [CARD_A, CARD_B] });

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const result = await dailyChallengesService.completeChallenge('user-1', 'fifaCards', 20, [
      { cardId: CARD_A, solved: true, cluesRevealed: 1 },
      { cardId: CARD_B, solved: false, cluesRevealed: 3 },
    ]);

    // claimed 20 (2 solves) but only 1 solved → 10 points → 10 coins
    expect(createCompletionMock).toHaveBeenCalledWith(expect.objectContaining({ score: 10, coinsAwarded: 10 }));
    expect(createCardOutcomesMock).toHaveBeenCalledWith('completion-1', [
      { cardId: CARD_A, solved: true, cluesRevealed: 1 },
      { cardId: CARD_B, solved: false, cluesRevealed: 3 },
    ]);
    expect(result.coinsAwarded).toBe(10);
  });

  it("rejects outcomes for cards outside today's set, duplicates, and partial coverage", async () => {
    getDailyFifaCardSetMock.mockResolvedValue({ challenge_day: '2026-09-02', card_ids: [CARD_A, CARD_B] });
    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');

    await expect(dailyChallengesService.completeChallenge('user-1', 'fifaCards', 10, [
      { cardId: CARD_C, solved: true, cluesRevealed: 0 },
      { cardId: CARD_A, solved: true, cluesRevealed: 0 },
    ])).rejects.toThrow(/not in today's set/);
    await expect(dailyChallengesService.completeChallenge('user-1', 'fifaCards', 10, [
      { cardId: CARD_A, solved: true, cluesRevealed: 0 },
      { cardId: CARD_A, solved: true, cluesRevealed: 0 },
    ])).rejects.toThrow(/Duplicate card outcome/);
    await expect(dailyChallengesService.completeChallenge('user-1', 'fifaCards', 10, [
      { cardId: CARD_A, solved: true, cluesRevealed: 0 },
    ])).rejects.toThrow(/one outcome per card/);
    expect(createCompletionMock).not.toHaveBeenCalled();
  });

  it('rejects a bare score with no outcomes, and completion before any set was served', async () => {
    getDailyFifaCardSetMock.mockResolvedValue({ challenge_day: '2026-09-02', card_ids: [CARD_A, CARD_B] });
    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    await expect(dailyChallengesService.completeChallenge('user-1', 'fifaCards', 9999)).rejects.toThrow(/one outcome per card/);

    getDailyFifaCardSetMock.mockResolvedValue(null);
    await expect(dailyChallengesService.completeChallenge('user-1', 'fifaCards', 0, [])).rejects.toThrow(/No FIFA Cards set/);
    expect(createCompletionMock).not.toHaveBeenCalled();
    expect(addCoinsMock).not.toHaveBeenCalled();
  });

  it('derives the score from reported solves, ignoring the client score', async () => {
    getDailyFifaCardSetMock.mockResolvedValue({ challenge_day: '2026-09-02', card_ids: [CARD_A, CARD_B] });
    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const result = await dailyChallengesService.completeChallenge('user-1', 'fifaCards', 0, [
      { cardId: CARD_A, solved: true, cluesRevealed: 1 },
      { cardId: CARD_B, solved: true, cluesRevealed: 1 },
    ]);
    expect(createCompletionMock).toHaveBeenCalledWith(expect.objectContaining({ score: 20, coinsAwarded: 20 }));
    expect(result.coinsAwarded).toBe(20);
  });
});

const DETECTIVE_CONFIG = {
  challenge_type: 'cardDetective', is_active: true, coin_reward: 100, xp_reward: 40,
  settings: { challengeType: 'cardDetective', categoryIds: [], cardCount: 2 },
};

describe('dailyChallengesService cardDetective', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listRecentlyServedQuestionsMock.mockResolvedValue([]);
    getConfigMock.mockResolvedValue(DETECTIVE_CONFIG);
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    listDistinctCompletionDaysMock.mockResolvedValue([]);
    createCompletionMock.mockResolvedValue({ id: 'completion-1' });
    addCoinsMock.mockResolvedValue({ coins: 1, tickets: 1 });
    grantXpMock.mockResolvedValue({ awarded: true, totalXp: 215 });
    createCardOutcomesMock.mockResolvedValue(undefined);
    runInTransactionMock.mockImplementation(async (callback: (txRepo: unknown) => Promise<unknown>) =>
      callback({
        getCompletionForUserOnDay: (...args: unknown[]) => getCompletionForUserOnDayMock(...args),
        createCompletion: (...args: unknown[]) => createCompletionMock(...args),
        addCoins: (...args: unknown[]) => addCoinsMock(...args),
        grantXp: (...args: unknown[]) => grantXpMock(...args),
        listDistinctCompletionDays: (...args: unknown[]) => listDistinctCompletionDaysMock(...args),
        createStreakBonusAward: (...args: unknown[]) => createStreakBonusAwardMock(...args),
        createCardOutcomes: (...args: unknown[]) => createCardOutcomesMock(...args),
      })
    );
  });

  it('allocates its own day set (not the FIFA Cards one) and serves clue prices', async () => {
    getDailyCardDetectiveSetMock.mockResolvedValue(null);
    allocateDailyCardDetectiveSetMock.mockResolvedValue({ challenge_day: '2026-09-06', card_ids: [CARD_A, CARD_B] });
    listFifaCardsByIdsMock.mockResolvedValue([fifaCardRow(CARD_A, 'Erling Haaland', 91), fifaCardRow(CARD_B, 'Kevin De Bruyne', 91)]);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const session = await dailyChallengesService.getChallengeSession('user-1', 'cardDetective', 'en');

    expect(allocateDailyCardDetectiveSetMock).toHaveBeenCalledWith(expect.any(String), 2, 'card-detective-rotation-v1');
    expect(getDailyFifaCardSetMock).not.toHaveBeenCalled();
    expect(allocateDailyFifaCardSetMock).not.toHaveBeenCalled();
    if (session.challengeType !== 'cardDetective') throw new Error('unreachable');
    expect(session.startCoins).toBe(100);
    expect(session.clueCosts).not.toHaveProperty('photo');
    expect(session.clueCosts.rating).toBe(25);
    expect(session.wrongGuessCost).toBe(15);
    expect(session.cards.map((card) => card.id)).toEqual([CARD_A, CARD_B]);
    expect(session.cards[0].faceUrl).toMatch(/\/imgs\/fifa-faces\/239085_24\.webp$/);
  });

  it('scores the coins left on solved cards only, pays floor(score / 10) coins, and stores coins_left', async () => {
    getDailyCardDetectiveSetMock.mockResolvedValue({ challenge_day: '2026-09-06', card_ids: [CARD_A, CARD_B] });

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const result = await dailyChallengesService.completeChallenge('user-1', 'cardDetective', 999, [
      { cardId: CARD_A, solved: true, cluesRevealed: 3, coinsLeft: 65 },
      { cardId: CARD_B, solved: false, cluesRevealed: 11, coinsLeft: 100 },
    ]);

    // claimed 999, derived 65 (unsolved card scores nothing) → 6 coins
    expect(createCompletionMock).toHaveBeenCalledWith(expect.objectContaining({ score: 65, coinsAwarded: 6 }));
    expect(createCardOutcomesMock).toHaveBeenCalledWith('completion-1', [
      { cardId: CARD_A, solved: true, cluesRevealed: 3, coinsLeft: 65 },
      { cardId: CARD_B, solved: false, cluesRevealed: 11, coinsLeft: 100 },
    ]);
    expect(result.coinsAwarded).toBe(6);
  });

  it('caps a perfect day at 100 coins and never exceeds the settings ceiling', async () => {
    getDailyCardDetectiveSetMock.mockResolvedValue({ challenge_day: '2026-09-06', card_ids: [CARD_A, CARD_B] });
    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const result = await dailyChallengesService.completeChallenge('user-1', 'cardDetective', 0, [
      { cardId: CARD_A, solved: true, cluesRevealed: 0, coinsLeft: 100 },
      { cardId: CARD_B, solved: true, cluesRevealed: 0, coinsLeft: 100 },
    ]);
    expect(createCompletionMock).toHaveBeenCalledWith(expect.objectContaining({ score: 200, coinsAwarded: 20 }));
    expect(result.coinsAwarded).toBe(20);
  });

  it('scores against the served set, not the current settings (a config edit never shrinks a legit round)', async () => {
    getConfigMock.mockResolvedValue({ ...DETECTIVE_CONFIG, settings: { ...DETECTIVE_CONFIG.settings, cardCount: 1 } });
    getDailyCardDetectiveSetMock.mockResolvedValue({ challenge_day: '2026-09-06', card_ids: [CARD_A, CARD_B] });
    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    await dailyChallengesService.completeChallenge('user-1', 'cardDetective', 0, [
      { cardId: CARD_A, solved: true, cluesRevealed: 0, coinsLeft: 100 },
      { cardId: CARD_B, solved: true, cluesRevealed: 0, coinsLeft: 100 },
    ]);
    expect(createCompletionMock).toHaveBeenCalledWith(expect.objectContaining({ score: 200, coinsAwarded: 20 }));
  });

  it('rejects outcomes without coins left, over the start balance, or with too many clues', async () => {
    getDailyCardDetectiveSetMock.mockResolvedValue({ challenge_day: '2026-09-06', card_ids: [CARD_A] });
    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');

    await expect(dailyChallengesService.completeChallenge('user-1', 'cardDetective', 0, [
      { cardId: CARD_A, solved: true, cluesRevealed: 1 },
    ])).rejects.toThrow(/coins left/);
    await expect(dailyChallengesService.completeChallenge('user-1', 'cardDetective', 0, [
      { cardId: CARD_A, solved: true, cluesRevealed: 1, coinsLeft: 101 },
    ])).rejects.toThrow(/coins left/);
    await expect(dailyChallengesService.completeChallenge('user-1', 'cardDetective', 0, [
      { cardId: CARD_A, solved: true, cluesRevealed: 12, coinsLeft: 10 },
    ])).rejects.toThrow(/Too many clues/);
    expect(createCompletionMock).not.toHaveBeenCalled();
  });

  it('keeps FIFA Cards on its own formula and clue limit (legacy request shape unchanged)', async () => {
    getConfigMock.mockResolvedValue(FIFA_CONFIG);
    getDailyFifaCardSetMock.mockResolvedValue({ challenge_day: '2026-09-06', card_ids: [CARD_A, CARD_B] });
    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');

    const result = await dailyChallengesService.completeChallenge('user-1', 'fifaCards', 0, [
      { cardId: CARD_A, solved: true, cluesRevealed: 2 },
      { cardId: CARD_B, solved: true, cluesRevealed: 3 },
    ]);
    expect(createCompletionMock).toHaveBeenCalledWith(expect.objectContaining({ score: 20, coinsAwarded: 20 }));
    expect(createCardOutcomesMock).toHaveBeenCalledWith('completion-1', [
      { cardId: CARD_A, solved: true, cluesRevealed: 2 },
      { cardId: CARD_B, solved: true, cluesRevealed: 3 },
    ]);
    expect(result.coinsAwarded).toBe(20);

    await expect(dailyChallengesService.completeChallenge('user-1', 'fifaCards', 0, [
      { cardId: CARD_A, solved: true, cluesRevealed: 4 },
      { cardId: CARD_B, solved: true, cluesRevealed: 0 },
    ])).rejects.toThrow(/Too many clues/);
  });
});

describe('dailyChallengesService session shaping (difficulty curve, answer balance, personal best)', () => {
  const categoryId = '11111111-1111-1111-1111-111111111111';
  const configFor = (challengeType: string, settings: Record<string, unknown>) => ({
    challenge_type: challengeType,
    is_active: true,
    sort_order: 1,
    show_on_home: true,
    coin_reward: 100,
    xp_reward: 20,
    settings: { categoryIds: [categoryId], ...settings },
    created_at: '2026-03-15T00:00:00.000Z',
    updated_at: '2026-03-15T00:00:00.000Z',
  });
  const mcqRow = (id: string, difficulty: string) => ({
    id,
    category_id: categoryId,
    difficulty,
    prompt: { en: `Question ${id}?` },
    explanation: null,
    category_name: { en: 'Football' },
    payload: {
      type: 'mcq_single',
      options: [
        { id: 'a', text: { en: `Right ${id}` }, is_correct: true },
        { id: 'b', text: { en: `Wrong ${id} 1` }, is_correct: false },
        { id: 'c', text: { en: `Wrong ${id} 2` }, is_correct: false },
        { id: 'd', text: { en: `Wrong ${id} 3` }, is_correct: false },
      ],
    },
  });
  const trueFalseRow = (id: string, isTrue: boolean) => ({
    id,
    category_id: categoryId,
    difficulty: 'easy',
    prompt: { en: `Statement ${id}` },
    explanation: null,
    category_name: { en: 'True or False' },
    payload: {
      type: 'true_false',
      options: [
        { id: 'true', text: { en: 'True' }, is_correct: isTrue },
        { id: 'false', text: { en: 'False' }, is_correct: !isTrue },
      ],
    },
  });
  const statSniperRow = (id: string, difficulty: string) => ({
    id,
    category_id: categoryId,
    difficulty,
    prompt: null,
    explanation: null,
    category_name: { en: 'Stats' },
    payload: { type: 'stat_sniper', kind: 'goals', prompt: { en: `Goals ${id}?` }, unit: { en: 'goals' }, value: 50, min: 0, max: 100, step: 1 },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    listRecentlyServedQuestionsMock.mockResolvedValue([]);
    recordServedQuestionsMock.mockResolvedValue(undefined);
    getCompletionForUserOnDayMock.mockResolvedValue(null);
    listByIdsMock.mockResolvedValue([{ id: categoryId, is_active: true }]);
    countPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue(100);
    getBestCompletionScoreBeforeDayMock.mockResolvedValue(null);
  });

  it('skips bank diagnostics for a healthy True/False session, but keeps shortage details', async () => {
    getConfigMock.mockResolvedValue(configFor('trueFalse', { questionCount: 2, secondsPerQuestion: 12 }));
    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([trueFalseRow('a', true), trueFalseRow('b', false)]);
    await dailyChallengesService.getChallengeSession('user-1', 'trueFalse');
    expect(countPublishedQuestionsByTypeAndCategoriesMock).not.toHaveBeenCalled();
    expect(listPublishedQuestionsByTypeAndCategoriesMock).toHaveBeenCalledTimes(1);
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([]);
    await expect(dailyChallengesService.getChallengeSession('user-2', 'trueFalse')).rejects.toMatchObject({
      details: { needed: 2, available: 0, rawPublishedAcrossAllCategories: 100, validPublishedAcrossAllCategories: 0 },
    });
  });

  it('keeps the Stat Sniper paper stable across locales with separate guest selection and player bests', async () => {
    getConfigMock.mockResolvedValue(configFor('statSniper', { questionCount: 5, secondsPerQuestion: 20 }));
    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const rows = Array.from({ length: 300 }, (_, i) => ({
      id: String(i), category_id: categoryId, difficulty: ['easy','medium','hard'][i % 3],
      payload: { type: 'stat_sniper', kind: 'goals', prompt: { en: 'Goals', es: 'Goles' },
        unit: { en: 'goals', es: 'goles' }, value: 3, min: 0, max: 10, step: 1 },
    }));
    listStatSniperCandidatesMock.mockResolvedValue(rows.map(({ id, difficulty }) => ({ id, difficulty })));
    listPublishedQuestionsByTypeAndCategoriesMock.mockImplementation((_type, _categories, { questionIds }) =>
      rows.filter(r => questionIds.includes(r.id)));
    getBestCompletionScoreBeforeDayMock.mockResolvedValueOnce(83).mockResolvedValueOnce(40);
    const session = async (id: string, locale: string, guest = false) => {
      const result = await dailyChallengesService.getChallengeSession(id, 'statSniper', locale, { guest });
      if (result.challengeType !== 'statSniper') throw new Error('wrong session');
      return result;
    };
    const a = await session('a', 'en');
    expect(listPublishedQuestionsByTypeAndCategoriesMock.mock.calls[0][2].questionIds.length).toBeLessThanOrEqual(10);
    // The selected payload disappears between reads. The full valid draw
    // must yield the same paper, irrespective of the database row order.
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValueOnce([]).mockResolvedValue([...rows].reverse());
    const b = await session('b', 'es');
    expect(listPublishedQuestionsByTypeAndCategoriesMock).toHaveBeenLastCalledWith('stat_sniper', expect.any(Array), { limit: 5000 });
    listStatSniperCandidatesMock.mockResolvedValueOnce(Array(5001).fill(rows[0]));
    const guest = await session('guest', 'en', true);
    expect(a.questions.map(q => q.id)).toEqual(b.questions.map(q => q.id));
    expect(a.questions.map(q => q.id)).not.toEqual(guest.questions.map(q => q.id));
    expect(b.questions[0].prompt).toBe('Goles');
    expect(a.personalBest).toBe(83);
    expect(b.personalBest).toBe(40);
    expect(guest).not.toHaveProperty('personalBest');
    expect(listRecentlyServedQuestionsMock).not.toHaveBeenCalled();
  });

  it('plays money drop easy → hard with a mix of tiers, and carries the earlier best bank', async () => {
    getConfigMock.mockResolvedValue(configFor('moneyDrop', { questionCount: 6, secondsPerQuestion: 30, startingMoney: 1000 }));
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([
      ...['e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e8'].map((id) => mcqRow(id, 'easy')),
      ...['m1', 'm2', 'm3'].map((id) => mcqRow(id, 'medium')),
      ...['h1', 'h2', 'h3'].map((id) => mcqRow(id, 'hard')),
    ]);
    getBestCompletionScoreBeforeDayMock.mockResolvedValue(640);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const session = await dailyChallengesService.getChallengeSession('user-1', 'moneyDrop');
    if (session.challengeType !== 'moneyDrop') throw new Error('wrong session type');

    const difficulties = session.questions.map((question) => question.difficulty);
    const rank = { easy: 0, medium: 1, hard: 2 } as Record<string, number>;
    expect(difficulties).toEqual([...difficulties].sort((a, b) => rank[a] - rank[b]));
    // 6 questions → 2 easy, 2 medium, 2 hard (not six easy ones from an easy-heavy pool).
    expect(difficulties.filter((d) => d === 'easy')).toHaveLength(2);
    expect(difficulties.filter((d) => d === 'hard')).toHaveLength(2);
    expect(session.personalBest).toBe(640);
    expect(getBestCompletionScoreBeforeDayMock).toHaveBeenCalledWith('user-1', 'moneyDrop', expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/));
  });

  it('leaves personalBest out (instead of failing the session) when the history read fails', async () => {
    getConfigMock.mockResolvedValue(configFor('moneyDrop', { questionCount: 1, secondsPerQuestion: 30, startingMoney: 1000 }));
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([mcqRow('e1', 'easy')]);
    getBestCompletionScoreBeforeDayMock.mockRejectedValue(new Error('db down'));

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const session = await dailyChallengesService.getChallengeSession('user-1', 'moneyDrop');

    expect(session).not.toHaveProperty('personalBest');
    expect(session.questions).toHaveLength(1);
  });

  it('never serves an all-true true-or-false set when the pool has false statements', async () => {
    getConfigMock.mockResolvedValue(configFor('trueFalse', { questionCount: 4, secondsPerQuestion: 12 }));
    // 18 true vs 2 false: an unbalanced random pick would usually be all true.
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([
      ...Array.from({ length: 18 }, (_, index) => trueFalseRow(`t${index}`, true)),
      trueFalseRow('f1', false),
      trueFalseRow('f2', false),
    ]);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const session = await dailyChallengesService.getChallengeSession('user-1', 'trueFalse');
      if (session.challengeType !== 'trueFalse') throw new Error('wrong session type');
      const answers = session.questions.map((question) => question.correctAnswer);
      expect(answers).toHaveLength(4);
      expect(answers).toContain(true);
      expect(answers).toContain(false);
      expect(new Set(session.questions.map((question) => question.id)).size).toBe(4);
    }
  });

  it('fetches the missing answer on its own when the random sample has none of it', async () => {
    getConfigMock.mockResolvedValue(configFor('trueFalse', { questionCount: 4, secondsPerQuestion: 12 }));
    // The general sample is all true; the false statements only come back from the answer-filtered query.
    listPublishedQuestionsByTypeAndCategoriesMock.mockImplementation(
      async (_type: string, _categories: string[], options?: { firstOptionCorrect?: boolean }) =>
        options?.firstOptionCorrect === false
          ? [trueFalseRow('rare-f1', false), trueFalseRow('rare-f2', false)]
          : Array.from({ length: 20 }, (_, index) => trueFalseRow(`only-t${index}`, true))
    );

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const session = await dailyChallengesService.getChallengeSession('user-1', 'trueFalse');
    if (session.challengeType !== 'trueFalse') throw new Error('wrong session type');

    expect(listPublishedQuestionsByTypeAndCategoriesMock).toHaveBeenCalledWith(
      'true_false',
      [categoryId],
      expect.objectContaining({ firstOptionCorrect: false })
    );
    const answers = session.questions.map((question) => question.correctAnswer);
    expect(answers).toHaveLength(4);
    expect(answers).toContain(false);
    expect(answers).toContain(true);
  });

  it('does not run the extra answer query when the sample is already balanced', async () => {
    getConfigMock.mockResolvedValue(configFor('trueFalse', { questionCount: 2, secondsPerQuestion: 12 }));
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([trueFalseRow('bt', true), trueFalseRow('bf', false)]);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    await dailyChallengesService.getChallengeSession('user-1', 'trueFalse');

    expect(listPublishedQuestionsByTypeAndCategoriesMock).not.toHaveBeenCalledWith(
      'true_false',
      expect.anything(),
      expect.objectContaining({ firstOptionCorrect: expect.any(Boolean) })
    );
  });

  it('carries the stat sniper best accuracy for members and omits it for guests', async () => {
    getConfigMock.mockResolvedValue(configFor('statSniper', { questionCount: 2, secondsPerQuestion: 20 }));
    listPublishedQuestionsByTypeAndCategoriesMock.mockResolvedValue([statSniperRow('s1', 'easy'), statSniperRow('s2', 'medium'), statSniperRow('s3', 'hard')]);
    getBestCompletionScoreBeforeDayMock.mockResolvedValue(71);

    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const member = await dailyChallengesService.getChallengeSession('user-1', 'statSniper');
    expect(member).toMatchObject({ challengeType: 'statSniper', personalBest: 71 });

    getBestCompletionScoreBeforeDayMock.mockClear();
    const guest = await dailyChallengesService.getChallengeSession('guest-1', 'statSniper', 'en', { guest: true });
    expect(guest).not.toHaveProperty('personalBest');
    expect(getBestCompletionScoreBeforeDayMock).not.toHaveBeenCalled();
  });
});
