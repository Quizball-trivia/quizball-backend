import { beforeEach, describe, expect, it, vi } from 'vitest';

import '../setup.js';

const runInTransactionMock = vi.fn();
const listConfigsMock = vi.fn();
const listCompletionsForUserOnDayMock = vi.fn();
const getConfigMock = vi.fn();
const getCompletionForUserOnDayMock = vi.fn();
const learnedLevelsMock = vi.fn();
const listStatSniperCandidatesMock = vi.fn();
const listPublishedQuestionsByTypeAndCategoriesMock = vi.fn();
const countPublishedQuestionsByTypeAndCategoriesMock = vi.fn();
const createCompletionMock = vi.fn();
const addCoinsMock = vi.fn();
const grantXpMock = vi.fn();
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
    learnedLevels: (...args: unknown[]) => learnedLevelsMock(...args),
    listStatSniperCandidates: (...args: unknown[]) => listStatSniperCandidatesMock(...args),
    listPublishedQuestionsByTypeAndCategories: (...args: unknown[]) => listPublishedQuestionsByTypeAndCategoriesMock(...args),
    countPublishedQuestionsByTypeAndCategories: (...args: unknown[]) => countPublishedQuestionsByTypeAndCategoriesMock(...args),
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

  it.each([
    ['footballLogic', 3, 60],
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
      addCoinsMock.mockResolvedValue({ coins: 1 });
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
        tickets: 5,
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

  it('allows dev reset only for admins', async () => {
    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');

    expect(() => dailyChallengesService.assertDevResetAllowed('admin')).not.toThrow();
    expect(() => dailyChallengesService.assertDevResetAllowed('user')).toThrow();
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
    addCoinsMock.mockResolvedValue({ coins: 1 });
    grantXpMock.mockResolvedValue({ awarded: true, totalXp: 215 });
  });

  it.each([
    // [type, settings, claimed score, recorded score, coins]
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
    addCoinsMock.mockResolvedValue({ coins: 1 });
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

  it('refuses to serve a stored set with dangling or duplicate ids', async () => {
    getDailyFifaCardSetMock.mockResolvedValue({ challenge_day: '2026-09-02', card_ids: [CARD_A, CARD_C] });
    listFifaCardsByIdsMock.mockResolvedValue([fifaCardRow(CARD_A, 'Erling Haaland', 91)]);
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
    addCoinsMock.mockResolvedValue({ coins: 1 });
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

  it.each([false, true])('starts with a stable Stat Sniper paper when learned levels are absent or unavailable (changed=%s)', async (changed) => {
    learnedLevelsMock.mockRejectedValue(new Error('unavailable'));
    getConfigMock.mockResolvedValue({ ...configFor('statSniper', { questionCount: 5, secondsPerQuestion: 20 }), has_learned_levels: changed });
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
    expect(learnedLevelsMock).toHaveBeenCalledTimes(changed ? 1 : 0);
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
});
