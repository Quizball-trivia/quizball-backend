import { z } from 'zod';

export const dailyChallengeTypeEnum = z.enum([
  'moneyDrop',
  'trueFalse',
  'clues',
  'countdown',
  'putInOrder',
  'imposter',
  'careerPath',
  'highLow',
  'footballLogic',
  'fifaCards',
  'cardDetective',
  'missingXi',
  'passChain',
  'statSniper',
]);

export const dailyChallengeMetadataSchema = z.object({
  challengeType: dailyChallengeTypeEnum,
  title: z.string().min(1),
  description: z.string().min(1),
  iconToken: z.enum([
    'dollarSign',
    'checkCircle',
    'lightbulb',
    'timer',
    'list',
    'users',
    'route',
    'trendingUp',
    'image',
    'cards',
  ]),
  coinReward: z.number().int().nonnegative(),
  xpReward: z.number().int().nonnegative(),
  showOnHome: z.boolean(),
  completedToday: z.boolean(),
  availableToday: z.boolean(),
});

export const adminDailyChallengeCategoryOptionSchema = z.object({
  id: z.string().uuid(),
  slug: z.string().min(1),
  name: z.record(z.string(), z.string().min(1)),
  questionCount: z.number().int().nonnegative(),
  easyCount: z.number().int().nonnegative(),
  mediumCount: z.number().int().nonnegative(),
  hardCount: z.number().int().nonnegative(),
});

const moneyDropSettingsBaseSchema = z.object({
  categoryIds: z.array(z.string().uuid()).default([]),
  questionCount: z.number().int().min(1).max(20),
  secondsPerQuestion: z.number().int().min(5).max(120),
  startingMoney: z.number().int().min(100).max(100000),
});

const trueFalseSettingsBaseSchema = z.object({
  categoryIds: z.array(z.string().uuid()).default([]),
  questionCount: z.number().int().min(1).max(20),
  secondsPerQuestion: z.number().int().min(5).max(120),
});

const countdownSettingsBaseSchema = z.object({
  categoryIds: z.array(z.string().uuid()).default([]),
  roundCount: z.number().int().min(1).max(10),
  secondsPerRound: z.number().int().min(5).max(180),
});

const cluesSettingsBaseSchema = z.object({
  categoryIds: z.array(z.string().uuid()).default([]),
  questionCount: z.number().int().min(1).max(20),
  secondsPerClueStep: z.number().int().min(3).max(60),
});

const putInOrderSettingsBaseSchema = z.object({
  categoryIds: z.array(z.string().uuid()).default([]),
  roundCount: z.number().int().min(1).max(10),
  itemsPerRound: z.number().int().min(3).max(8),
});

const imposterSettingsBaseSchema = z.object({
  categoryIds: z.array(z.string().uuid()).default([]),
  questionCount: z.number().int().min(1).max(20),
  secondsPerQuestion: z.number().int().min(5).max(120),
});

const careerPathSettingsBaseSchema = z.object({
  categoryIds: z.array(z.string().uuid()).default([]),
  questionCount: z.number().int().min(1).max(20),
  secondsPerQuestion: z.number().int().min(5).max(120),
});

const highLowSettingsBaseSchema = z.object({
  categoryIds: z.array(z.string().uuid()).default([]),
  roundCount: z.number().int().min(1).max(10),
  secondsPerRound: z.number().int().min(5).max(180),
});

const footballLogicSettingsBaseSchema = z.object({
  categoryIds: z.array(z.string().uuid()).default([]),
  questionCount: z.number().int().min(1).max(20),
  secondsPerQuestion: z.number().int().min(5).max(120),
});

const missingXiSettingsBaseSchema = z.object({
  categoryIds: z.array(z.string().uuid()).default([]),
  squadCount: z.number().int().min(1).max(5),
  secondsPerSquad: z.number().int().min(30).max(300),
});

const passChainSettingsBaseSchema = z.object({
  categoryIds: z.array(z.string().uuid()).default([]),
  puzzleCount: z.number().int().min(1).max(5),
  secondsPerPuzzle: z.number().int().min(30).max(300),
});

const statSniperSettingsBaseSchema = z.object({
  categoryIds: z.array(z.string().uuid()).default([]),
  questionCount: z.number().int().min(1).max(20),
  secondsPerQuestion: z.number().int().min(10).max(120),
});

// FIFA Cards draws from the fifa_cards pool, not from questions; categoryIds is
// kept (always empty) so the settings union stays shape-compatible.
const fifaCardsSettingsBaseSchema = z.object({
  categoryIds: z.array(z.string().uuid()).default([]),
  cardCount: z.number().int().min(1).max(10),
});

export const moneyDropSettingsSchema = moneyDropSettingsBaseSchema;
export const trueFalseSettingsSchema = trueFalseSettingsBaseSchema;
export const countdownSettingsSchema = countdownSettingsBaseSchema;
export const cluesSettingsSchema = cluesSettingsBaseSchema;
export const putInOrderSettingsSchema = putInOrderSettingsBaseSchema;
export const imposterSettingsSchema = imposterSettingsBaseSchema;
export const careerPathSettingsSchema = careerPathSettingsBaseSchema;
export const highLowSettingsSchema = highLowSettingsBaseSchema;
export const footballLogicSettingsSchema = footballLogicSettingsBaseSchema;
export const fifaCardsSettingsSchema = fifaCardsSettingsBaseSchema;
// Card Detective plays the same pool; start coins and clue prices are server constants.
const cardDetectiveSettingsBaseSchema = z.object({
  categoryIds: z.array(z.string().uuid()).default([]),
  cardCount: z.number().int().min(1).max(10),
});
export const cardDetectiveSettingsSchema = cardDetectiveSettingsBaseSchema;
export const missingXiSettingsSchema = missingXiSettingsBaseSchema;
export const passChainSettingsSchema = passChainSettingsBaseSchema;
export const statSniperSettingsSchema = statSniperSettingsBaseSchema;

const moneyDropSettingsOpenApiSchema = moneyDropSettingsBaseSchema.extend({
  challengeType: z.literal('moneyDrop'),
});
const trueFalseSettingsOpenApiSchema = trueFalseSettingsBaseSchema.extend({
  challengeType: z.literal('trueFalse'),
});
const countdownSettingsOpenApiSchema = countdownSettingsBaseSchema.extend({
  challengeType: z.literal('countdown'),
});
const cluesSettingsOpenApiSchema = cluesSettingsBaseSchema.extend({
  challengeType: z.literal('clues'),
});
const putInOrderSettingsOpenApiSchema = putInOrderSettingsBaseSchema.extend({
  challengeType: z.literal('putInOrder'),
});
const imposterSettingsOpenApiSchema = imposterSettingsBaseSchema.extend({
  challengeType: z.literal('imposter'),
});
const careerPathSettingsOpenApiSchema = careerPathSettingsBaseSchema.extend({
  challengeType: z.literal('careerPath'),
});
const highLowSettingsOpenApiSchema = highLowSettingsBaseSchema.extend({
  challengeType: z.literal('highLow'),
});
const footballLogicSettingsOpenApiSchema = footballLogicSettingsBaseSchema.extend({
  challengeType: z.literal('footballLogic'),
});
const fifaCardsSettingsOpenApiSchema = fifaCardsSettingsBaseSchema.extend({
  challengeType: z.literal('fifaCards'),
});
const cardDetectiveSettingsOpenApiSchema = cardDetectiveSettingsBaseSchema.extend({
  challengeType: z.literal('cardDetective'),
});
const missingXiSettingsOpenApiSchema = missingXiSettingsBaseSchema.extend({
  challengeType: z.literal('missingXi'),
});
const passChainSettingsOpenApiSchema = passChainSettingsBaseSchema.extend({
  challengeType: z.literal('passChain'),
});
const statSniperSettingsOpenApiSchema = statSniperSettingsBaseSchema.extend({
  challengeType: z.literal('statSniper'),
});

export const dailyChallengeSettingsSchema = z.discriminatedUnion('challengeType', [
  moneyDropSettingsOpenApiSchema,
  trueFalseSettingsOpenApiSchema,
  countdownSettingsOpenApiSchema,
  cluesSettingsOpenApiSchema,
  putInOrderSettingsOpenApiSchema,
  imposterSettingsOpenApiSchema,
  careerPathSettingsOpenApiSchema,
  highLowSettingsOpenApiSchema,
  footballLogicSettingsOpenApiSchema,
  fifaCardsSettingsOpenApiSchema,
  cardDetectiveSettingsOpenApiSchema,
  missingXiSettingsOpenApiSchema,
  passChainSettingsOpenApiSchema,
  statSniperSettingsOpenApiSchema,
]);

export const dailyChallengeConfigResponseSchema = dailyChallengeMetadataSchema.extend({
  settings: dailyChallengeSettingsSchema,
  sortOrder: z.number().int(),
  isActive: z.boolean(),
  availableCategories: z.array(adminDailyChallengeCategoryOptionSchema),
});

export const listDailyChallengesResponseSchema = z.object({
  items: z.array(dailyChallengeMetadataSchema),
});

export const listAdminDailyChallengesResponseSchema = z.object({
  items: z.array(dailyChallengeConfigResponseSchema),
});

const moneyDropQuestionSchema = z.object({
  id: z.string().uuid(),
  category: z.string().min(1),
  difficulty: z.enum(['easy', 'medium', 'hard']),
  prompt: z.string().min(1),
  options: z.array(z.string().min(1)).length(4),
  correctAnswerIndex: z.number().int().min(0).max(3),
  clue: z.string().nullable(),
});

const trueFalseQuestionSchema = z.object({
  id: z.string().uuid(),
  category: z.string().min(1),
  difficulty: z.enum(['easy', 'medium', 'hard']),
  prompt: z.string().min(1),
  trueLabel: z.string().min(1),
  falseLabel: z.string().min(1),
  correctAnswer: z.boolean(),
});

const imposterQuestionSchema = z.object({
  id: z.string().uuid(),
  category: z.string().min(1),
  difficulty: z.enum(['easy', 'medium', 'hard']),
  prompt: z.string().min(1),
  options: z.array(
    z.object({
      id: z.string().min(1),
      text: z.string().min(1),
    })
  ).min(4),
  correctOptionIds: z.array(z.string().min(1)).min(1),
});

const countdownRoundSchema = z.object({
  id: z.string().uuid(),
  category: z.string().min(1),
  prompt: z.string().min(1),
  answerGroups: z.array(
    z.object({
      id: z.string().min(1),
      display: z.string().min(1),
      acceptedAnswers: z.array(z.string().min(1)).min(1),
      shown: z.array(z.string().min(1)).optional(),
    })
  ),
});

const clueQuestionSchema = z.object({
  id: z.string().uuid(),
  category: z.string().min(1),
  difficulty: z.enum(['easy', 'medium', 'hard']),
  displayAnswer: z.string().min(1),
  acceptedAnswers: z.array(z.string().min(1)).min(1),
  clues: z.array(
    z.object({
      type: z.enum(['text', 'emoji']),
      content: z.string().min(1),
    })
  ).min(1),
});

const putInOrderRoundSchema = z.object({
  id: z.string().uuid(),
  category: z.string().min(1),
  prompt: z.string().min(1),
  direction: z.enum(['asc', 'desc']),
  items: z.array(
    z.object({
      id: z.string().min(1),
      label: z.string().min(1),
      details: z.string().nullable(),
      emoji: z.string().nullable(),
      sortValue: z.number(),
    })
  ).min(3),
});

const careerPathQuestionSchema = z.object({
  id: z.string().uuid(),
  category: z.string().min(1),
  difficulty: z.enum(['easy', 'medium', 'hard']),
  prompt: z.string().min(1),
  clubs: z.array(z.string().min(1)).min(2),
  // English club names, index-aligned with `clubs`, for crest lookup on the client.
  clubMatchNames: z.array(z.string().min(1)).min(2),
  displayAnswer: z.string().min(1),
  acceptedAnswers: z.array(z.string().min(1)).min(1),
});

const highLowRoundSchema = z.object({
  id: z.string().uuid(),
  category: z.string().min(1),
  difficulty: z.enum(['easy', 'medium', 'hard']),
  prompt: z.string().min(1),
  statLabel: z.string().min(1),
  matchups: z.array(
    z.object({
      id: z.string().min(1),
      leftName: z.string().min(1),
      leftValue: z.number(),
      rightName: z.string().min(1),
      rightValue: z.number(),
    })
  ).min(1),
});

const footballLogicQuestionSchema = z.object({
  id: z.string().uuid(),
  category: z.string().min(1),
  difficulty: z.enum(['easy', 'medium', 'hard']),
  prompt: z.string().min(1).nullable(),
  imageAUrl: z.string().url(),
  imageBUrl: z.string().url(),
  displayAnswer: z.string().min(1),
  acceptedAnswers: z.array(z.string().min(1)).min(1),
  explanation: z.string().nullable(),
});

const missingXiSlotSchema = z.object({
  id: z.string().min(1),
  position: z.string().min(1),
  number: z.number().int().nullable(),
  x: z.number(),
  y: z.number(),
  name: z.string().min(1),
  acceptedAnswers: z.array(z.string().min(1)).min(1),
  /** First-party face image (Grid bucket) shown once the shirt is named or revealed; null when none. */
  imageUrl: z.string().nullable(),
});

const missingXiSquadSchema = z.object({
  id: z.string().uuid(),
  difficulty: z.enum(['easy', 'medium', 'hard']),
  team: z.string().min(1),
  opponent: z.string().min(1),
  matchLabel: z.string().min(1),
  score: z.string().nullable(),
  formation: z.string().min(1),
  slots: z.array(missingXiSlotSchema).length(11),
});

/** How two consecutive chain players are connected: same club, or the same coach (≥5 games under them). */
const passChainLinkKindSchema = z.enum(['club', 'manager']);

const passChainPlayerSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1),
  /** Club names in the session locale — shown under the node so the player can reason about links. */
  clubs: z.array(z.string()),
  imageUrl: z.string().nullable(),
});

const passChainPuzzleSchema = z.object({
  id: z.string().uuid(),
  difficulty: z.enum(['easy', 'medium', 'hard']),
  /** Shortest chain in links; the score compares the player's chain against it. */
  par: z.number().int().positive(),
  start: passChainPlayerSchema,
  target: passChainPlayerSchema,
  /** One optimal path (intermediates + the club that links each step), for the skip/timeout reveal. */
  solution: z.array(z.object({ player: passChainPlayerSchema, via: z.string(), kind: passChainLinkKindSchema })).min(1),
});

export const passChainLinkBodySchema = z.object({
  puzzleId: z.string().uuid(),
  /** The player at the end of the chain so far (start or the last accepted link). */
  fromPlayerId: z.string().uuid(),
  text: z.string().trim().min(1).max(80),
  locale: z.string().max(10).optional(),
});

export const passChainLinkResponseSchema = z.object({
  /** unknown: no such player; noLink: known player who never shared a club with `from`; linked: accepted. */
  status: z.enum(['linked', 'unknown', 'noLink']),
  /** With unknown: several players share the name, or it is only a first name. */
  why: z.enum(['which_one', 'surname_needed']).optional(),
  player: passChainPlayerSchema.nullable(),
  viaClub: z.string().nullable(),
  viaKind: passChainLinkKindSchema.nullable(),
  /** True when the accepted player shares a club or coach with the target (chain complete). */
  reachesTarget: z.boolean(),
  targetClub: z.string().nullable(),
  targetKind: passChainLinkKindSchema.nullable(),
});

const statSniperQuestionSchema = z.object({
  id: z.string().uuid(),
  difficulty: z.enum(['easy', 'medium', 'hard']),
  kind: z.string().min(1),
  prompt: z.string().min(1),
  unit: z.string().min(1),
  /** The true value; scoring is proximity within the slider span (client-side, like the other dailies). */
  value: z.number(),
  min: z.number(),
  max: z.number(),
  step: z.number().positive(),
});

export const statSniperLeaderboardEntrySchema = z.object({
  userId: z.string().uuid(),
  rank: z.number().int().positive(),
  username: z.string(),
  avatarCustomization: z.unknown().nullable(),
  ballId: z.string().optional(),
  country: z.string().nullable(),
  /** Accuracy 0–100: average proximity points over the day's questions. */
  score: z.number().int(),
});

export const statSniperLeaderboardResponseSchema = z.object({
  challengeDay: z.string(),
  entries: z.array(statSniperLeaderboardEntrySchema),
  me: z.object({ rank: z.number().int().positive(), score: z.number().int(), total: z.number().int() }).nullable(),
});

const fifaCardSessionCardSchema = z.object({
  id: z.string().uuid(),
  edition: z.string().min(1),
  editionLabel: z.string().min(1),
  /** Display name revealed once solved. */
  name: z.string().min(1),
  /** Accepted answers (typo/accent/transliteration tolerant on the client). */
  acceptedAnswers: z.array(z.string().min(1)).min(1),
  overall: z.number().int(),
  position: z.string(),
  nation: z.string(),
  nationCode: z.string(),
  league: z.string(),
  club: z.string(),
  /** League and club in the reader's language; `league` and `club` stay as they stand on the card, the badges are found by them. */
  leagueName: z.string().optional(),
  clubName: z.string().optional(),
  stats: z.object({
    pac: z.number().int(), sho: z.number().int(), pas: z.number().int(),
    dri: z.number().int(), def: z.number().int(), phy: z.number().int(),
  }),
  /** Signed, app-relative face URL for the reveal; null when no photo is available. */
  faceUrl: z.string().nullable(),
  difficulty: z.enum(['easy', 'medium', 'hard', 'veryHard']),
});

export const cardDetectiveClueCostsSchema = z.object({
  rating: z.number().int().nonnegative(),
  position: z.number().int().nonnegative(),
  nation: z.number().int().nonnegative(),
  league: z.number().int().nonnegative(),
  club: z.number().int().nonnegative(),
  pac: z.number().int().nonnegative(),
  sho: z.number().int().nonnegative(),
  pas: z.number().int().nonnegative(),
  dri: z.number().int().nonnegative(),
  def: z.number().int().nonnegative(),
  phy: z.number().int().nonnegative(),
});

// The player's best score on an earlier day, shown as a target. null = never completed
// before; absent = unknown (guest play, or history unavailable). Additive for older clients.
const personalBestSchema = z.number().int().nonnegative().nullable().optional();

export const dailyChallengeSessionResponseSchema = z.discriminatedUnion('challengeType', [
  z.object({
    challengeType: z.literal('moneyDrop'),
    title: z.string().min(1),
    description: z.string().min(1),
    questionCount: z.number().int().positive(),
    secondsPerQuestion: z.number().int().positive(),
    startingMoney: z.number().int().positive(),
    /** Best final bank on an earlier day. */
    personalBest: personalBestSchema,
    questions: z.array(moneyDropQuestionSchema).min(1),
  }),
  z.object({
    challengeType: z.literal('trueFalse'),
    title: z.string().min(1),
    description: z.string().min(1),
    questionCount: z.number().int().positive(),
    secondsPerQuestion: z.number().int().positive(),
    questions: z.array(trueFalseQuestionSchema).min(1),
  }),
  z.object({
    challengeType: z.literal('countdown'),
    title: z.string().min(1),
    description: z.string().min(1),
    roundCount: z.number().int().positive(),
    secondsPerRound: z.number().int().positive(),
    /** Most answers found on an earlier day. */
    personalBest: personalBestSchema,
    rounds: z.array(countdownRoundSchema).min(1),
  }),
  z.object({
    challengeType: z.literal('clues'),
    title: z.string().min(1),
    description: z.string().min(1),
    questionCount: z.number().int().positive(),
    secondsPerClueStep: z.number().int().positive(),
    questions: z.array(clueQuestionSchema).min(1),
  }),
  z.object({
    challengeType: z.literal('putInOrder'),
    title: z.string().min(1),
    description: z.string().min(1),
    roundCount: z.number().int().positive(),
    itemsPerRound: z.number().int().positive(),
    rounds: z.array(putInOrderRoundSchema).min(1),
  }),
  z.object({
    challengeType: z.literal('imposter'),
    title: z.string().min(1),
    description: z.string().min(1),
    questionCount: z.number().int().positive(),
    secondsPerQuestion: z.number().int().positive(),
    questions: z.array(imposterQuestionSchema).min(1),
  }),
  z.object({
    challengeType: z.literal('careerPath'),
    title: z.string().min(1),
    description: z.string().min(1),
    questionCount: z.number().int().positive(),
    secondsPerQuestion: z.number().int().positive(),
    questions: z.array(careerPathQuestionSchema).min(1),
  }),
  z.object({
    challengeType: z.literal('highLow'),
    title: z.string().min(1),
    description: z.string().min(1),
    roundCount: z.number().int().positive(),
    secondsPerRound: z.number().int().positive(),
    rounds: z.array(highLowRoundSchema).min(1),
  }),
  z.object({
    challengeType: z.literal('footballLogic'),
    title: z.string().min(1),
    description: z.string().min(1),
    questionCount: z.number().int().positive(),
    secondsPerQuestion: z.number().int().positive(),
    questions: z.array(footballLogicQuestionSchema).min(1),
  }),
  z.object({
    challengeType: z.literal('missingXi'),
    title: z.string().min(1),
    description: z.string().min(1),
    squadCount: z.number().int().positive(),
    secondsPerSquad: z.number().int().positive(),
    squads: z.array(missingXiSquadSchema).min(1),
  }),
  z.object({
    challengeType: z.literal('passChain'),
    title: z.string().min(1),
    description: z.string().min(1),
    puzzleCount: z.number().int().positive(),
    secondsPerPuzzle: z.number().int().positive(),
    puzzles: z.array(passChainPuzzleSchema).min(1),
  }),
  z.object({
    challengeType: z.literal('statSniper'),
    title: z.string().min(1),
    description: z.string().min(1),
    questionCount: z.number().int().positive(),
    secondsPerQuestion: z.number().int().positive(),
    /** Best average accuracy (0–100) on an earlier day. */
    personalBest: personalBestSchema,
    questions: z.array(statSniperQuestionSchema).min(1),
  }),
  z.object({
    challengeType: z.literal('fifaCards'),
    title: z.string().min(1),
    description: z.string().min(1),
    cardCount: z.number().int().positive(),
    pointsPerSolve: z.number().int().positive(),
    cards: z.array(fifaCardSessionCardSchema).min(1),
  }),
  z.object({
    challengeType: z.literal('cardDetective'),
    title: z.string().min(1),
    description: z.string().min(1),
    cardCount: z.number().int().positive(),
    /** Clue coins each card starts with; a solve scores the coins left. */
    startCoins: z.number().int().positive(),
    clueCosts: cardDetectiveClueCostsSchema,
    wrongGuessCost: z.number().int().nonnegative(),
    cards: z.array(fifaCardSessionCardSchema).min(1),
  }),
]);

export const dailyChallengeCardOutcomeSchema = z.object({
  cardId: z.string().uuid(),
  solved: z.boolean(),
  /** FIFA Cards: 0..3 identity clues; Card Detective: 0..11 purchased slots (no photo clue). */
  cluesRevealed: z.number().int().min(0).max(12).default(0),
  /** Card Detective only: clue coins left when the card was resolved. */
  coinsLeft: z.number().int().min(0).max(100).optional(),
});

export const completeDailyChallengeBodySchema = z.object({
  score: z.number().int().nonnegative().default(0),
  /** Per-card results (FIFA Cards / Card Detective); validated against the day's set server-side. */
  outcomes: z.array(dailyChallengeCardOutcomeSchema).max(10).optional(),
});

export const completeDailyChallengeResponseSchema = z.object({
  challengeType: dailyChallengeTypeEnum,
  completedToday: z.literal(true),
  coinsAwarded: z.number().int().nonnegative(),
  streakBonusAwarded: z.number().int().nonnegative(),
  dailyStreakDays: z.number().int().positive(),
  nextStreakBonusCoins: z.number().int().nonnegative(),
  xpAwarded: z.number().int().nonnegative(),
  wallet: z.object({
    coins: z.number().int().nonnegative(),
    tickets: z.number().int().nonnegative()
      .describe('Deprecated: always 5. Kept only for clients cached before tickets were removed.'),
  }).optional(),
});

export const dailyComebackStateResponseSchema = z.object({
  projectedStreakDays: z.number().int().positive(),
  tomorrowBonusCoins: z.number().int().nonnegative(),
  rewardEnabled: z.boolean(),
  remindersEnabled: z.boolean(),
  reminderScheduled: z.boolean(),
  reminderAt: z.string().datetime({ offset: true }).nullable(),
});

export const setDailyComebackReminderBodySchema = z.object({
  enabled: z.boolean(),
});

export const setDailyComebackReminderResponseSchema = z.object({
  enabled: z.boolean(),
  reminderAt: z.string().datetime({ offset: true }).nullable(),
});

export const resetDailyChallengeResponseSchema = z.object({
  challengeType: dailyChallengeTypeEnum,
  reset: z.literal(true),
});

export const updateDailyChallengeConfigSchema = z.object({
  isActive: z.boolean(),
  sortOrder: z.number().int(),
  showOnHome: z.boolean(),
  coinReward: z.number().int().nonnegative(),
  xpReward: z.number().int().nonnegative(),
  settings: dailyChallengeSettingsSchema,
});

export const dailyChallengeParamSchema = z.object({
  challengeType: dailyChallengeTypeEnum,
});

export const dailyChallengeLocaleQuerySchema = z.object({
  locale: z.string().min(2).max(16).optional(),
});

export const dailyChallengeRecommendationsQuerySchema = z.object({
  locale: z.string().min(2).max(16).optional(),
  /** The challenge just finished — excluded from the row and used for tag similarity. */
  justPlayed: dailyChallengeTypeEnum.optional(),
  limit: z.coerce.number().int().min(1).max(6).optional(),
});

export type DailyChallengeType = z.infer<typeof dailyChallengeTypeEnum>;
export type MoneyDropSettings = z.infer<typeof moneyDropSettingsSchema>;
export type TrueFalseSettings = z.infer<typeof trueFalseSettingsSchema>;
export type CountdownSettings = z.infer<typeof countdownSettingsSchema>;
export type CluesSettings = z.infer<typeof cluesSettingsSchema>;
export type PutInOrderSettings = z.infer<typeof putInOrderSettingsSchema>;
export type ImposterSettings = z.infer<typeof imposterSettingsSchema>;
export type CareerPathSettings = z.infer<typeof careerPathSettingsSchema>;
export type HighLowSettings = z.infer<typeof highLowSettingsSchema>;
export type FootballLogicSettings = z.infer<typeof footballLogicSettingsSchema>;
export type FifaCardsSettings = z.infer<typeof fifaCardsSettingsSchema>;
export type MissingXiSettings = z.infer<typeof missingXiSettingsSchema>;
export type PassChainSettings = z.infer<typeof passChainSettingsSchema>;
export type StatSniperSettings = z.infer<typeof statSniperSettingsSchema>;
export type StatSniperLeaderboardResponse = z.infer<typeof statSniperLeaderboardResponseSchema>;
export type PassChainLinkBody = z.infer<typeof passChainLinkBodySchema>;
export type PassChainLinkResponse = z.infer<typeof passChainLinkResponseSchema>;
export type DailyChallengeCardOutcome = z.infer<typeof dailyChallengeCardOutcomeSchema>;
export type DailyChallengeSettings = z.infer<typeof dailyChallengeSettingsSchema>;
export type AdminDailyChallengeCategoryOption = z.infer<typeof adminDailyChallengeCategoryOptionSchema>;
export type DailyChallengeSessionResponse = z.infer<typeof dailyChallengeSessionResponseSchema>;
export type DailyChallengeConfigResponse = z.infer<typeof dailyChallengeConfigResponseSchema>;
export type CompleteDailyChallengeBody = z.infer<typeof completeDailyChallengeBodySchema>;
export type SetDailyComebackReminderBody = z.infer<typeof setDailyComebackReminderBodySchema>;
export type UpdateDailyChallengeConfigBody = z.infer<typeof updateDailyChallengeConfigSchema>;
export type DailyChallengeParam = z.infer<typeof dailyChallengeParamSchema>;
export type DailyChallengeLocaleQuery = z.infer<typeof dailyChallengeLocaleQuerySchema>;
