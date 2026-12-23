import { getRandom, seededShuffle } from '../../core/rng.js';
import { matchesRepo } from './matches.repo.js';
import { matchAnswersRepo } from './match-answers.repo.js';
import { matchEventsRepo } from './match-events.repo.js';
import { matchPlayersRepo } from './match-players.repo.js';
import { matchQuestionsRepo } from './match-questions.repo.js';
import { sql, type TransactionSql } from '../../db/index.js';
import type { Json } from '../../db/types.js';
import type {
  MatchAnswerRow,
  MatchGoalEventRow,
  MatchPlayerRow,
  MatchQuestionPhaseKind,
} from './matches.types.js';
import { lobbiesRepo } from '../lobbies/lobbies.repo.js';
import { rankedService } from '../ranked/ranked.service.js';
import { usersRepo } from '../users/users.repo.js';
import { isPersistentBot } from '../users/ai-classification.js';
import { reservationService } from '../synthetic-bots/reservation.service.js';
import { syntheticBotsRepo } from '../synthetic-bots/synthetic-bots.repo.js';
import { syntheticBotSelectionService } from '../synthetic-bots/synthetic-bot-selection.service.js';
import { buildPersistentBotModelPin } from '../bots/persistent-bot-context.service.js';
import { logger } from '../../core/index.js';
import { AppError, ErrorCode } from '../../core/errors.js';
import { questionPayloadSchema } from '../questions/questions.schemas.js';
import { mergeLocalizedAcceptedAnswers } from '../../lib/localization.js';
import type {
  ClueItemDTO,
  CountdownQuestionDTO,
  DraftCategory,
  GameQuestionDTO,
  MatchRoundReveal,
  MatchVariant,
  MultipleChoiceQuestionDTO,
  PutInOrderQuestionDTO,
} from '../../realtime/socket.types.js';
import type {
  MatchRow,
  MatchQuestionWithCategory,
} from './matches.types.js';
import type { RankedLobbyContext } from '../lobbies/lobbies.types.js';
import {
  attachPartnerRankedEntriesInTx,
  settlePartnerRankedMatchSafely,
  type PartnerRankedCause,
} from '../partners/games/ranked/ranked-entries.js';
import { afterPartnerSettle } from '../partners/games/kit.js';
import { partnerBegin } from '../partners/partner-analytics.js';
import { PARTNER_BOT_FIXED_RP } from '../partners/games/ranked/ranked-policy.js';

/**
 * Ensure a JSONB field is a proper object (handles double-encoded strings from DB).
 */
function ensureI18nObject(field: unknown): Record<string, string> {
  if (!field) return {};
  if (typeof field === 'object' && !Array.isArray(field)) return field as Record<string, string>;
  if (typeof field === 'string') {
    try {
      const parsed = JSON.parse(field);
      if (typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* fall through */ }
    return { en: field };
  }
  return {};
}

const PUT_IN_ORDER_INSTRUCTION_I18N = {
  desc: {
    en: 'highest to lowest',
    es: 'de mayor a menor',
    tr: 'büyükten küçüğe',
    ka: 'მაღლიდან დაბლისკენ',
    ru: 'от большего к меньшему',
    pt: 'do maior para o menor',
    de: 'absteigend',
    id: "tertinggi ke terendah",
    ar: "من الأعلى إلى الأدنى",
    it: 'dal più alto al più basso',
    fr: 'du plus grand au plus petit',
    el: 'από το μεγαλύτερο στο μικρότερο',
  },
  asc: {
    en: 'lowest to highest',
    es: 'de menor a mayor',
    tr: 'küçükten büyüğe',
    ka: 'დაბლიდან მაღლისკენ',
    ru: 'от меньшего к большему',
    pt: 'do menor para o maior',
    de: 'aufsteigend',
    id: "terendah ke tertinggi",
    ar: "من الأدنى إلى الأعلى",
    it: 'dal più basso al più alto',
    fr: 'du plus petit au plus grand',
    el: 'από το μικρότερο στο μεγαλύτερο',
  },
} as const satisfies Record<'asc' | 'desc', Record<string, string>>;

function getPutInOrderInstruction(direction: 'asc' | 'desc'): Record<string, string> {
  return { ...PUT_IN_ORDER_INSTRUCTION_I18N[direction] };
}

function shuffleArray<T>(input: readonly T[]): T[] {
  const arr = [...input];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(getRandom() * (i + 1));
    [arr[i], arr[j]] = [arr[j]!, arr[i]!];
  }
  return arr;
}

// Shuffle until the result is not already the correct order — otherwise the
// player sees the answer pre-arranged and wins for free.
function shuffleDifferentlyFromCorrect<T>(
  itemsInCorrectOrder: readonly T[],
  idOf: (item: T) => string,
): T[] {
  if (itemsInCorrectOrder.length <= 1) return [...itemsInCorrectOrder];
  const correctIds = itemsInCorrectOrder.map(idOf);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const candidate = shuffleArray(itemsInCorrectOrder);
    const sameAsCorrect = candidate.every((item, index) => idOf(item) === correctIds[index]);
    if (!sameAsCorrect) return candidate;
  }
  // Defensive fallback: swap first two to guarantee a different order.
  const fallback = [...itemsInCorrectOrder];
  [fallback[0], fallback[1]] = [fallback[1]!, fallback[0]!];
  return fallback;
}

interface CountdownAnswerGroupEvaluation {
  id: string;
  display: Record<string, string>;
  acceptedAnswers: string[];
}

interface PutInOrderEvaluationItem {
  id: string;
  label: Record<string, string>;
  details?: Record<string, string> | null;
  emoji?: string | null;
  sortValue: number;
}

export type MatchQuestionEvaluation =
  | {
      kind: 'multipleChoice';
      correctIndex: number;
    }
  | {
      kind: 'countdown';
      answerGroups: CountdownAnswerGroupEvaluation[];
    }
  | {
      kind: 'putInOrder';
      direction: 'asc' | 'desc';
      items: PutInOrderEvaluationItem[];
    }
  | {
      kind: 'clues';
      acceptedAnswers: string[];
      displayAnswer: Record<string, string>;
      clues: ClueItemDTO[];
    };

export interface BuiltMatchQuestionPayload {
  question: GameQuestionDTO;
  evaluation: MatchQuestionEvaluation;
  reveal: MatchRoundReveal;
  categoryId: string;
  phaseKind: 'normal' | 'shot' | 'last_attack' | 'penalty';
  phaseRound: number | null;
  shooterSeat: 1 | 2 | null;
  attackerSeat: 1 | 2 | null;
}

function buildQuestionAssets(row: MatchQuestionWithCategory, matchId: string): {
  question: GameQuestionDTO;
  evaluation: MatchQuestionEvaluation;
  reveal: MatchRoundReveal;
} | null {
  const parsed = questionPayloadSchema.safeParse(row.payload);
  if (!parsed.success) {
    logger.warn({ questionId: row.question_id, errors: parsed.error.flatten() }, 'Malformed question payload');
    return null;
  }

  const common = {
    id: row.question_id,
    categoryId: row.category_id,
    categoryName: ensureI18nObject(row.category_name),
    difficulty: row.difficulty,
  };

  switch (parsed.data.type) {
    case 'mcq_single': {
      if (!parsed.data.options.some((option) => option.is_correct)) {
        logger.warn({ questionId: row.question_id }, 'MCQ question has no correct option');
        return null;
      }

      // Shuffle the answer options so a given question doesn't always show them
      // in the same order / with the correct answer in the same slot. The order
      // is deterministic per (match, question): both players — and any cache
      // rebuild after reconnect — derive the IDENTICAL order from the same seed,
      // while it differs across matches. correctIndex is recomputed for the
      // shuffled order.
      const shuffledOptions = seededShuffle(parsed.data.options, `${matchId}:${row.q_index}`);
      const correctIndex = shuffledOptions.findIndex((option) => option.is_correct);

      const question: MultipleChoiceQuestionDTO = {
        kind: 'multipleChoice',
        ...common,
        prompt: ensureI18nObject(row.prompt),
        options: shuffledOptions.map((option) => ensureI18nObject(option.text)),
        image: parsed.data.image
          ? {
            url: parsed.data.image.url,
            width: parsed.data.image.width,
            height: parsed.data.image.height,
            aspectRatio: parsed.data.image.aspect_ratio,
          }
          : undefined,
        explanation: null,
      };

      return {
        question,
        evaluation: {
          kind: 'multipleChoice',
          correctIndex,
        },
        reveal: {
          kind: 'multipleChoice',
          correctIndex,
        },
      };
    }

    case 'countdown_list': {
      const answerGroups = parsed.data.answer_groups.map((group) => {
        const display = ensureI18nObject(group.display);
        return {
          id: group.id,
          display,
          acceptedAnswers: mergeLocalizedAcceptedAnswers(group.accepted_answers, display),
        };
      });

      const question: CountdownQuestionDTO = {
        kind: 'countdown',
        ...common,
        prompt: ensureI18nObject(parsed.data.prompt),
        answerSlotCount: answerGroups.length,
      };

      return {
        question,
        evaluation: {
          kind: 'countdown',
          answerGroups,
        },
        reveal: {
          kind: 'countdown',
          answerGroups: answerGroups.map((group) => ({
            id: group.id,
            display: group.display,
          })),
        },
      };
    }

    case 'put_in_order': {
      const direction = parsed.data.direction;
      const items = parsed.data.items.map((item) => ({
        id: item.id,
        label: ensureI18nObject(item.label),
        details: item.details ? ensureI18nObject(item.details) : null,
        emoji: item.emoji ?? null,
        sortValue: item.sort_value,
      }));

      // sort_value represents rank/position (1 = first in correct order).
      // The direction field is a display hint for the player, not a sort modifier.
      const correctOrder = [...items].sort((left, right) =>
        left.sortValue - right.sortValue
      );

      // Shuffle items before sending to client so the player isn't handed the
      // answer pre-arranged. DB rows often arrive in their correct rank order
      // because admins enter them sequentially, which let players submit the
      // default order and win for free.
      const shuffledForClient = shuffleDifferentlyFromCorrect(correctOrder, (item) => item.id);

      const question: PutInOrderQuestionDTO = {
        kind: 'putInOrder',
        ...common,
        prompt: ensureI18nObject(parsed.data.prompt),
        instruction: getPutInOrderInstruction(direction),
        direction,
        items: shuffledForClient.map((item) => ({
          id: item.id,
          label: item.label,
          details: item.details,
          emoji: item.emoji,
        })),
      };

      return {
        question,
        evaluation: {
          kind: 'putInOrder',
          direction,
          items,
        },
        reveal: {
          kind: 'putInOrder',
          correctOrder,
        },
      };
    }

    case 'clue_chain': {
      const clues = parsed.data.clues.map((clue) => ({
        type: clue.type,
        content: ensureI18nObject(clue.content),
      }));

      return {
        question: {
          kind: 'clues',
          ...common,
          prompt: ensureI18nObject(row.prompt),
          clues,
        },
        evaluation: {
          kind: 'clues',
          acceptedAnswers: mergeLocalizedAcceptedAnswers(
            parsed.data.accepted_answers,
            ensureI18nObject(parsed.data.display_answer)
          ),
          displayAnswer: ensureI18nObject(parsed.data.display_answer),
          clues,
        },
        reveal: {
          kind: 'clues',
          displayAnswer: ensureI18nObject(parsed.data.display_answer),
        },
      };
    }

    default:
      logger.warn({ questionId: row.question_id, type: (parsed.data as { type: string }).type }, 'Unknown question type');
      return null;
  }
}

export const POSSESSION_QUESTIONS_PER_HALF = 6;
export const POSSESSION_TOTAL_NORMAL_QUESTIONS = POSSESSION_QUESTIONS_PER_HALF * 2;
export const PARTY_QUIZ_TOTAL_QUESTIONS = 10;

export type MatchWinnerDecisionMethod =
  | 'goals'
  | 'penalty_goals'
  | 'total_points'
  | 'total_points_fallback'
  | 'forfeit'
  | 'draw';

/** Legacy reservation of the retired Q4 image slot; kept only for parsing. */
export interface ReservedImageMcq {
  questionId: string;
  imageUrl: string;
}

export interface PossessionStatePayload {
  version: 1;
  variant: 'friendly_possession' | 'ranked_sim';
  phase: 'NORMAL_PLAY' | 'LAST_ATTACK' | 'HALFTIME' | 'PENALTY_SHOOTOUT' | 'COMPLETED';
  half: 1 | 2;
  possessionDiff: number;
  kickOffSeat: 1 | 2;
  /**
   * Seat currently holding the 2× speed streak. It only becomes active after a
   * player wins two qualifying normal rounds in a row. While set, that seat's
   * possession gain is doubled on the NEXT round. Cleared on wrong/slower/tie
   * or a goal. null = no active streak.
   */
  speedStreakHolderSeat: 1 | 2 | null;
  /**
   * Internal qualification progress for the next 2× streak. Not sent to the
   * client; used so the first faster-correct round starts the streak setup but
   * does not show/apply 2× yet.
   */
  speedStreakCandidateSeat: 1 | 2 | null;
  speedStreakCandidateCount: number;
  goals: { seat1: number; seat2: number };
  penaltyGoals: { seat1: number; seat2: number };
  normalQuestionsPerHalf: number;
  normalQuestionsAnsweredInHalf: number;
  normalQuestionsAnsweredTotal: number;
  lastAttack: {
    attackerSeat: 1 | 2 | null;
  };
  halftime: {
    deadlineAt: string | null;
    uiReadyAt: string | null;
    /**
     * How many times finalizeHalftime has extended the deadline waiting for a
     * client to signal `match:halftime_ui_ready`. Bounded — once the cap is
     * reached the ban window force-opens so broken clients can't stall.
     */
    readyDeferCount: number;
    categoryOptions: DraftCategory[];
    firstHalfShownCategoryIds: string[];
    firstBanSeat: 1 | 2 | null;
    bans: {
      seat1: string | null;
      seat2: string | null;
    };
    /**
     * What this ban interlude is for. The penalty shootout reuses the entire
     * HALFTIME ban machinery via this discriminator: 'penalty' makes finalize
     * exit into PENALTY_SHOOTOUT (with the chosen category as penaltyCategoryId)
     * instead of the second half.
     *
     * 'second_half_preset' means the host picked the second-half category in the
     * lobby, so there is nothing to ban: categoryOptions holds that single
     * category, the ban/ui_ready machinery is skipped, and finalize goes straight
     * to half 2 after a short reveal.
     */
    purpose: 'second_half' | 'second_half_preset' | 'penalty';
  };
  penalty: {
    round: number;
    shooterSeat: 1 | 2;
    suddenDeath: boolean;
    kicksTaken: { seat1: number; seat2: number };
    attempts?: { seat1: Array<'goal' | 'miss'>; seat2: Array<'goal' | 'miss'> };
  };
  /** Category chosen in the penalty ban phase; read only during PENALTY_SHOOTOUT. */
  penaltyCategoryId: string | null;
  /**
   * Legacy: the retired Q4 image slot's per-half reservation. No longer
   * written; still parsed so matches that were live across the deploy load.
   */
  imageMcq?: {
    half1?: ReservedImageMcq | null;
    half2?: ReservedImageMcq | null;
  };
  currentQuestion: {
    qIndex: number;
    phaseKind: 'normal' | 'last_attack' | 'penalty';
    phaseRound: number;
    shooterSeat: 1 | 2 | null;
    attackerSeat: 1 | 2 | null;
  } | null;
  winnerDecisionMethod: MatchWinnerDecisionMethod | null;
  stateVersionCounter: number;
}

export interface PartyQuizStatePayload {
  version: 1;
  variant: 'friendly_party_quiz';
  totalQuestions: number;
  currentQuestion: {
    qIndex: number;
    correctIndex?: number;
  } | null;
  answeredUserIds: string[];
  droppedUserIds: string[];
  winnerDecisionMethod: MatchWinnerDecisionMethod | null;
  stateVersionCounter: number;
}

export interface MatchCreationResult {
  match: MatchRow;
  playerIds: string[];
  variant: MatchVariant;
}

export type MatchStatePayload = PossessionStatePayload | PartyQuizStatePayload;

export function createInitialPossessionState(
  variant: 'friendly_possession' | 'ranked_sim'
): PossessionStatePayload {
  return {
    version: 1,
    variant,
    phase: 'NORMAL_PLAY',
    half: 1,
    possessionDiff: 0,
    kickOffSeat: 1,
    speedStreakHolderSeat: null,
    speedStreakCandidateSeat: null,
    speedStreakCandidateCount: 0,
    goals: { seat1: 0, seat2: 0 },
    penaltyGoals: { seat1: 0, seat2: 0 },
    normalQuestionsPerHalf: POSSESSION_QUESTIONS_PER_HALF,
    normalQuestionsAnsweredInHalf: 0,
    normalQuestionsAnsweredTotal: 0,
    lastAttack: {
      attackerSeat: null,
    },
    imageMcq: {},
    halftime: {
      deadlineAt: null,
      uiReadyAt: null,
      readyDeferCount: 0,
      categoryOptions: [],
      firstHalfShownCategoryIds: [],
      firstBanSeat: null,
      bans: {
        seat1: null,
        seat2: null,
      },
      purpose: 'second_half',
    },
    penalty: {
      round: 0,
      shooterSeat: 1,
      suddenDeath: false,
      kicksTaken: {
        seat1: 0,
        seat2: 0,
      },
      attempts: {
        seat1: [],
        seat2: [],
      },
    },
    penaltyCategoryId: null,
    currentQuestion: null,
    winnerDecisionMethod: null,
    stateVersionCounter: 0,
  };
}

export function createInitialPartyQuizState(
  totalQuestions = PARTY_QUIZ_TOTAL_QUESTIONS
): PartyQuizStatePayload {
  return {
    version: 1,
    variant: 'friendly_party_quiz',
    totalQuestions,
    currentQuestion: null,
    answeredUserIds: [],
    droppedUserIds: [],
    winnerDecisionMethod: null,
    stateVersionCounter: 0,
  };
}

export function resolveMatchVariant(
  statePayload: unknown,
  mode: 'friendly' | 'ranked',
  durableVariant?: string | null,
): MatchVariant | 'auction' {
  if (
    durableVariant === 'friendly_possession'
    || durableVariant === 'friendly_party_quiz'
    || durableVariant === 'football_grid'
    || durableVariant === 'ranked_sim'
  ) {
    return durableVariant as MatchVariant;
  }
  // Auction persists in the shared matches table, but its authoritative state
  // and realtime lifecycle live in the auction subsystem. Return the known
  // discriminator so generic callers can opt out explicitly; only genuinely
  // unknown durable values are rejected below.
  if (durableVariant === 'auction') return 'auction';
  // Once the durable discriminator is present it is authoritative. Silently
  // falling back here would let a future/invalid variant enter the possession
  // engine, which can corrupt both its state payload and reward path.
  if (durableVariant != null) {
    throw new Error(`Unsupported durable match variant: ${durableVariant}`);
  }
  const candidate = statePayload as Partial<{ variant: MatchVariant }> | null;
  if (
    candidate?.variant === 'friendly_possession' ||
    candidate?.variant === 'friendly_party_quiz' ||
    candidate?.variant === 'football_grid' ||
    candidate?.variant === 'ranked_sim'
  ) {
    return candidate.variant;
  }

  return mode === 'ranked' ? 'ranked_sim' : 'friendly_possession';
}

export const matchesService = {
  async createMatchFromLobby(params: {
    lobbyId: string;
    mode: 'friendly' | 'ranked';
    variant: MatchVariant;
    hostUserId: string;
    categoryAId: string;
    categoryBId: string | null;
    isDev?: boolean;
    totalQuestions?: number;
    /** Partner ranked pool: stamps provenance and moves the partner players' plays onto the match atomically. */
    partnerPool?: string | null;
    /** The lobby's partner players (their plays attach to the match). */
    partnerUserIds?: string[];
  }): Promise<MatchCreationResult> {
    const members = await lobbiesRepo.listMembersWithUser(params.lobbyId);
    const memberIds = members.map((m) => m.user_id);
    let playerIds: string[];

    if (params.variant === 'friendly_party_quiz') {
      if (memberIds.length < 2 || memberIds.length > 6) {
        throw new AppError(
          'Party quiz requires between 2 and 6 members',
          400,
          ErrorCode.BAD_REQUEST
        );
      }

      const hostIndex = memberIds.indexOf(params.hostUserId);
      if (hostIndex <= 0) {
        playerIds = [...memberIds];
      } else {
        playerIds = [params.hostUserId, ...memberIds.filter((id) => id !== params.hostUserId)];
      }
    } else {
      if (memberIds.length !== 2) {
        throw new AppError(
          'Lobby must have exactly 2 members to create a match',
          400,
          ErrorCode.BAD_REQUEST
        );
      }

      const hostIndex = memberIds.indexOf(params.hostUserId);
      let seat1: string;
      let seat2: string;

      if (hostIndex !== -1) {
        seat1 = params.hostUserId;
        const candidateSeat2 = memberIds.find((id) => id !== seat1);

        if (!candidateSeat2 || candidateSeat2 === seat1) {
          logger.error(
            { lobbyId: params.lobbyId, hostUserId: params.hostUserId, memberIds, candidateSeat2 },
            'Invalid lobby state: could not determine second player'
          );
          seat1 = memberIds[0];
          seat2 = memberIds[1];
        } else {
          seat2 = candidateSeat2;
        }
      } else {
        logger.warn(
          { lobbyId: params.lobbyId, hostUserId: params.hostUserId, memberIds },
          'Host not found in lobby members, using first two members'
        );
        seat1 = memberIds[0];
        seat2 = memberIds[1];
      }

      playerIds = [seat1, seat2];
    }

    // For ranked AI matches, store a stable AI context so matchmaking, gameplay and settlement
    // all use the same synthetic opponent RP and difficulty profile.
    let rankedContext: RankedLobbyContext | null = null;
    // The persistent roster bot to transfer its reservation onto this match
    // (atomically with creation). null for ephemeral / human-vs-human.
    let persistentBotUserId: string | null = null;
    let persistentMatchHumanId: string | null = null;
    if (params.mode === 'ranked') {
      const [seat1, seat2] = playerIds;
      const [user1, user2] = await Promise.all([
        usersRepo.getById(seat1),
        usersRepo.getById(seat2),
      ]);

      let humanUserId: string | null = null;
      const hasAiOpponent = Boolean(user1?.is_ai) !== Boolean(user2?.is_ai);
      if (hasAiOpponent) {
        if (user1 && !user1.is_ai) humanUserId = seat1;
        else if (user2 && !user2.is_ai) humanUserId = seat2;
      }

      const aiUser = user1?.is_ai ? user1 : user2?.is_ai ? user2 : null;
      const aiSeatId = user1?.is_ai ? seat1 : user2?.is_ai ? seat2 : null;
      // Require hasAiOpponent (XOR: exactly one AI) AND a resolved human — so ONLY
      // a genuine human-vs-persistent-bot match enters the persistent branch. A
      // bot-vs-bot pairing (both is_ai) would XOR to false → excluded here. (Ranked
      // bot-vs-bot does not exist in prod: burn-in uses its own writer, not this
      // path — this is a defensive guard so a stray bot-vs-bot could never try to
      // transfer a single reservation onto both seats.)
      const persistentOpponent =
        hasAiOpponent && humanUserId != null && aiUser != null && aiSeatId != null && isPersistentBot(aiUser);

      if (hasAiOpponent && !humanUserId) {
        logger.warn(
          { lobbyId: params.lobbyId, seat1, seat2 },
          'Could not determine human player for ranked AI context'
        );
      } else if (persistentOpponent && aiSeatId) {
        // Persistent bot: NO aiAnchorRp (settlement + payloads read the bot's
        // real profile, PR3). Difficulty comes from the calibrated model pinned
        // below (PR8); the RP-derived bridge remains the fallback when no
        // calibration is active. Placement is derived per-side at settlement,
        // never pinned here.
        //
        // ANY failure here ABORTS creation (rethrow) — we must NOT silently drop
        // the persistent branch and create a match whose reservation is never
        // transferred (Sol P1-D). The lobby retains the bot and the caller's
        // retry re-enters this path.
        try {
          if (params.partnerPool) {
            // Fixed strength, no calibrated pin (and so no governor offset) for partner matches.
            rankedContext = rankedService.buildPersistentBotMatchContext(PARTNER_BOT_FIXED_RP);
            persistentBotUserId = aiSeatId;
            persistentMatchHumanId = humanUserId;
            logger.info({ lobbyId: params.lobbyId, humanUserId, persistentBotUserId, rankedContext }, 'Built partner bot ranked context for match');
          } else {
          const botProfile = await rankedService.ensureProfile(aiSeatId);
          rankedContext = rankedService.buildPersistentBotMatchContext(botProfile.rp);
          persistentBotUserId = aiSeatId;
          persistentMatchHumanId = humanUserId;
          // PR8: pin the active calibrated model params + the bot's frozen skill
          // inputs into ranked_context so a mid-match params refresh can't alter
          // the live bot (§1.7). Reuses the botProfile already loaded here. A
          // missing calibration returns null → possession-ai falls back to the
          // RP-derived bridge; never fatal.
          const pin = await buildPersistentBotModelPin(aiSeatId, botProfile.rp);
          if (pin) {
            rankedContext = { ...rankedContext, persistentBotModel: pin };
          }
          logger.info(
            { lobbyId: params.lobbyId, humanUserId, persistentBotUserId, paramsVersion: pin?.paramsVersion ?? null, rankedContext },
            'Built persistent-bot ranked context for match'
          );
          }
        } catch (err) {
          logger.error(
            { err, botUserId: aiSeatId, fn: 'createMatchFromLobby' },
            'Failed to load persistent-bot ranked profile; aborting match creation (will retry with the same bot)'
          );
          throw err;
        }
      } else if (humanUserId && params.partnerPool) {
        rankedContext = rankedService.buildPersistentBotMatchContext(PARTNER_BOT_FIXED_RP);
      } else if (humanUserId) {
        try {
          const profile = await rankedService.ensureProfile(humanUserId);
          rankedContext = rankedService.buildAiMatchContext(profile);
          logger.info(
            { lobbyId: params.lobbyId, humanUserId, rankedContext },
            'Built ranked AI context for match'
          );
        } catch (err) {
          if (err instanceof AppError) throw err;
          logger.error(
            { err, humanUserId, fn: 'createMatchFromLobby' },
            'Failed to load ranked profile; proceeding without ranked context'
          );
        }
      }

    }

    const totalQuestions = params.totalQuestions
      ?? (params.variant === 'friendly_party_quiz' ? PARTY_QUIZ_TOTAL_QUESTIONS : POSSESSION_TOTAL_NORMAL_QUESTIONS);
    const statePayload =
      params.variant === 'friendly_party_quiz'
        ? createInitialPartyQuizState(totalQuestions)
        : createInitialPossessionState(params.variant === 'ranked_sim' ? 'ranked_sim' : 'friendly_possession');

    // Persistent-bot path commits the match row, its players, AND the
    // reservation's match_id in ONE transaction so a match can never exist
    // without its reservation being handed off (and vice versa). The ephemeral
    // path keeps the exact two-statement sequence it had before (flag-off
    // inertness: reservationService.transferInTx is a no-op when the flag is off
    // or no reservation exists, so this branch is byte-equivalent then).
    const partnerPool = params.mode === 'ranked' ? params.partnerPool ?? null : null;
    const match = persistentBotUserId || partnerPool
      ? await partnerBegin(async (tx) => {
          if (!persistentBotUserId) {
            // Same lobby lock as draft activation/abort: a partner match and a concurrent lobby teardown are ordered.
            await syntheticBotsRepo.takeLobbyAdvisoryLockTx(tx, params.lobbyId);
            const created = await matchesRepo.createMatch({
              lobbyId: params.lobbyId,
              mode: params.mode,
              categoryAId: params.categoryAId,
              categoryBId: params.categoryBId,
              totalQuestions,
              statePayload,
              rankedContext,
              isDev: params.isDev,
              partnerPool,
            }, tx);
            await matchPlayersRepo.insertMatchPlayers(
              created.id,
              playerIds.map((userId, index) => ({ userId, seat: index + 1 })),
              tx,
            );
            await attachPartnerRankedEntriesInTx(tx, {
              matchId: created.id,
              lobbyId: params.lobbyId,
              userIds: params.partnerUserIds ?? [],
            });
            return created;
          }
          // Take the SAME per-lobby advisory lock the draft activation + abort
          // take, as the FIRST statement — so match creation and a concurrent
          // reservation abort have a TOTAL ORDER on the lobby. This closes the
          // interleaving where an abort's EXISTS(active match) sees none, this tx
          // then commits the match + transfer, and the abort still tears down the
          // just-created live match's lobby/members (nulling matches.lobby_id).
          // With both paths taking the lobby advisory lock FIRST (before any row
          // lock), the ordering is consistent → no split state and no deadlock.
          await syntheticBotsRepo.takeLobbyAdvisoryLockTx(tx, params.lobbyId);
          const created = await matchesRepo.createMatch({
            lobbyId: params.lobbyId,
            mode: params.mode,
            categoryAId: params.categoryAId,
            categoryBId: params.categoryBId,
            totalQuestions,
            statePayload,
            rankedContext,
            isDev: params.isDev,
            partnerPool,
          }, tx);
          await matchPlayersRepo.insertMatchPlayers(
            created.id,
            playerIds.map((userId, index) => ({ userId, seat: index + 1 })),
            tx,
          );
          if (partnerPool) {
            await attachPartnerRankedEntriesInTx(tx, {
              matchId: created.id,
              lobbyId: params.lobbyId,
              userIds: params.partnerUserIds ?? [],
            });
          }
          const transferred = await reservationService.transferInTx(tx, {
            botUserId: persistentBotUserId!,
            lobbyId: params.lobbyId,
            matchId: created.id,
          });
          if (!transferred) {
            // The reservation could not be handed off (it was released/re-keyed
            // out from under us, or the lobby no longer owns it). We must NOT
            // commit a persistent-bot match without its reservation — throw to
            // ROLL BACK the whole tx (match + players). The lobby retains the bot
            // and the caller's retry re-enters selection/creation (Sol P1-D).
            throw new AppError(
              'Persistent-bot reservation transfer failed; aborting match creation',
              409,
              ErrorCode.CONFLICT,
            );
          }
          // Bump the bot's Georgia-day counter + session timestamp INSIDE the
          // same tx — exactly-once per match by construction (the transfer above
          // is proven to have happened), never lost to a post-commit crash.
          await syntheticBotsRepo.bumpMatchesTodayAndSelectedAtTx(tx, persistentBotUserId!);
          return created;
        })
      : await matchesRepo.createMatch({
          lobbyId: params.lobbyId,
          mode: params.mode,
          categoryAId: params.categoryAId,
          categoryBId: params.categoryBId,
          totalQuestions,
          statePayload,
          rankedContext,
          isDev: params.isDev,
        });

    if (!persistentBotUserId && !partnerPool) {
      await matchPlayersRepo.insertMatchPlayers(
        match.id,
        playerIds.map((userId, index) => ({
          userId,
          seat: index + 1,
        }))
      );
    } else if (persistentMatchHumanId && persistentBotUserId) {
      // The Georgia-day counter + session timestamp were bumped inside the
      // creation tx above. Recording the human's recent opponent is a Redis-only
      // LRU (not a durable counter), so it stays best-effort after commit.
      void syntheticBotSelectionService
        .recordRecentlyFaced(persistentMatchHumanId, persistentBotUserId)
        .catch(() => undefined);
    }

    if (params.variant === 'friendly_party_quiz') {
      try {
        // Party clients answer at nearly the same time, so lazily selecting and
        // inserting one question per match on every round created a thundering
        // herd of two extra DB acquisitions per transition. Select the complete
        // pack once and bulk-insert it. The existing lazy path remains a safe
        // fallback for any candidate that cannot be normalized.
        const candidates = await matchQuestionsRepo.getRandomQuestionCandidatesForMatch({
          matchId: match.id,
          categoryIds: [params.categoryAId],
          difficulties: ['easy', 'medium', 'hard'],
          limit: totalQuestions,
        });
        const seededQuestions = candidates.flatMap((candidate, qIndex) => {
          const parsed = questionPayloadSchema.safeParse(candidate.payload);
          if (!parsed.success || parsed.data.type !== 'mcq_single') return [];
          const correctIndex = parsed.data.options.findIndex((option) => option.is_correct === true);
          if (correctIndex < 0) return [];
          return [{
            qIndex,
            questionId: candidate.id,
            categoryId: candidate.category_id,
            correctIndex,
            phaseKind: 'normal' as const,
            phaseRound: qIndex + 1,
          }];
        });
        if (seededQuestions.length > 0) {
          await matchQuestionsRepo.insertMatchQuestions(match.id, seededQuestions);
        }
        if (seededQuestions.length < totalQuestions) {
          logger.warn(
            {
              matchId: match.id,
              requested: totalQuestions,
              seeded: seededQuestions.length,
            },
            'Party quiz question pack was only partially seeded; lazy selection will fill gaps',
          );
        }
      } catch (err) {
        // Match creation must remain available if pre-seeding is temporarily
        // overloaded. The durable kickoff and existing lazy per-round picker
        // can still construct the pack later.
        logger.warn(
          { err, matchId: match.id },
          'Failed to pre-seed party quiz question pack; using lazy selection',
        );
      }
    }

    return {
      match,
      playerIds,
      variant: params.variant,
    };
  },

  async buildGameQuestion(matchId: string, qIndex: number): Promise<GameQuestionDTO | null> {
    const row = await matchQuestionsRepo.getMatchQuestion(matchId, qIndex);
    if (!row) return null;
    return buildQuestionAssets(row, matchId)?.question ?? null;
  },

  async buildMatchQuestionPayload(matchId: string, qIndex: number): Promise<BuiltMatchQuestionPayload | null> {
    const row: MatchQuestionWithCategory | null = await matchQuestionsRepo.getMatchQuestion(matchId, qIndex);
    if (!row) return null;

    logger.debug({
      matchId,
      qIndex,
      questionId: row.question_id,
    }, 'Building match question payload');

    const assets = buildQuestionAssets(row, matchId);
    if (!assets) {
      return null;
    }

    return {
      question: assets.question,
      evaluation: assets.evaluation,
      reveal: assets.reveal,
      categoryId: row.category_id,
      phaseKind: row.phase_kind,
      phaseRound: row.phase_round,
      shooterSeat: row.shooter_seat as 1 | 2 | null,
      attackerSeat: row.attacker_seat as 1 | 2 | null,
    };
  },

  /**
   * Persist the server-authoritative party question state and its visible
   * timing as one SQL statement. A joined target CTE means a missing match or
   * question updates neither row; any statement failure rolls both updates
   * back. Keeping this as one statement also avoids the extra begin/commit
   * round trips of an explicit transaction on the synchronized kickoff path.
   */
  async persistPartyQuestionDispatch(params: {
    matchId: string;
    qIndex: number;
    statePayload: unknown;
    shownAt: Date;
    deadlineAt: Date;
  }): Promise<{ droppedUserIds: string[] }> {
    const jsonPayload = sql.json(params.statePayload as Json ?? null);
    const [result] = await sql<Array<{ match_updated: boolean; question_updated: boolean; dropped: string[] | null }>>`
      WITH target AS (
        SELECT m.id AS match_id, mq.q_index
        FROM matches m
        JOIN match_questions mq
          ON mq.match_id = m.id
         AND mq.q_index = ${params.qIndex}
        WHERE m.id = ${params.matchId}
      ),
      -- The payload was built from an earlier read: keep any dropout committed since (the row as updated is the
      -- latest committed one), so a dispatch never restores a dropped player.
      updated_match AS (
        UPDATE matches m
        SET state_payload = jsonb_set(${jsonPayload}::jsonb, '{droppedUserIds}', (
              SELECT COALESCE(jsonb_agg(DISTINCT d.user_id), '[]'::jsonb)
              FROM jsonb_array_elements_text(
                COALESCE(m.state_payload->'droppedUserIds', '[]'::jsonb) || COALESCE((${jsonPayload}::jsonb)->'droppedUserIds', '[]'::jsonb)
              ) AS d(user_id)
            )),
            current_q_index = GREATEST(m.current_q_index, ${params.qIndex}),
            updated_at = NOW()
        FROM target
        WHERE m.id = target.match_id
        RETURNING m.id, m.state_payload->'droppedUserIds' AS dropped
      ),
      updated_question AS (
        UPDATE match_questions mq
        SET shown_at = ${params.shownAt},
            deadline_at = ${params.deadlineAt}
        FROM target
        WHERE mq.match_id = target.match_id
          AND mq.q_index = target.q_index
        RETURNING mq.match_id
      )
      SELECT
        EXISTS (SELECT 1 FROM updated_match) AS match_updated,
        EXISTS (SELECT 1 FROM updated_question) AS question_updated,
        (SELECT dropped FROM updated_match) AS dropped
    `;

    if (!result?.match_updated || !result.question_updated) {
      throw new AppError(
        'Party question dispatch target is missing',
        409,
        ErrorCode.CONFLICT,
        { matchId: params.matchId, qIndex: params.qIndex },
      );
    }
    return { droppedUserIds: result.dropped ?? [] };
  },

  async computeAvgTimes(matchId: string): Promise<Map<string, number | null>> {
    const rows = await matchAnswersRepo.getAverageTimes(matchId);
    return new Map(rows.map((row) => [row.user_id, row.avg_time_ms]));
  },

  /** Save all average answer times and return the roster in one atomic statement, including players with no answers. */
  async refreshPlayerAverageTimes(matchId: string): Promise<MatchPlayerRow[]> {
    return sql<MatchPlayerRow[]>`
      WITH averages AS (
        SELECT mp.user_id, AVG(ma.time_ms)::int AS avg_time_ms
        FROM match_players mp LEFT JOIN match_answers ma ON ma.match_id = mp.match_id AND ma.user_id = mp.user_id
        WHERE mp.match_id = ${matchId}
        GROUP BY mp.user_id
      ), updated AS (
        UPDATE match_players mp SET avg_time_ms = a.avg_time_ms
        FROM averages a WHERE mp.match_id = ${matchId} AND mp.user_id = a.user_id
        RETURNING mp.*
      )
      SELECT * FROM updated ORDER BY seat
    `;
  },

  /**
   * Abandon an active match. A partner ranked match settles its partner plays in the same transaction (default
   * cause: a server-side end, both plays returned).
   */
  async abandonMatchIfActive(matchId: string, partnerCause?: PartnerRankedCause): Promise<boolean> {
    let partner = false;
    const abandoned = await partnerBegin(async (tx) => {
      const done = await matchesRepo.abandonMatch(matchId, tx);
      if (!done) return false;
      const [row] = await tx.unsafe<{ partner_pool: string | null }[]>(
        'SELECT partner_pool FROM matches WHERE id = $1',
        [matchId],
      );
      if (row?.partner_pool) {
        partner = true;
        await settlePartnerRankedMatchSafely(tx, matchId, partnerCause ?? { kind: 'server_failure' });
      }
      return true;
    });
    if (partner) afterPartnerSettle();
    return abandoned as boolean;
  },

  async abandonMatch(matchId: string, partnerCause?: PartnerRankedCause): Promise<void> {
    const abandoned = await this.abandonMatchIfActive(matchId, partnerCause);
    if (!abandoned) {
      throw new AppError(
        'Match is not active or does not exist',
        400,
        ErrorCode.BAD_REQUEST
      );
    }
  },

  /**
   * Flip a match to "completed" and fan stats out to the per-user
   * `user_mode_match_stats` aggregate. Atomic — if the stats upsert
   * throws, the match completion rolls back too, so the match stays
   * in 'active' and the caller can retry. Idempotent on subsequent
   * calls (the `WHERE status = 'active'` guard short-circuits).
   *
   * Owns the win/loss/draw policy and the is_dev skip rule — those
   * were business rules previously living in matches.repo.completeMatch,
   * which violated the "repos = data writes only" boundary.
   *
   * `options.placements` (a possession draw: 1 for both) are written in the
   * SAME transaction as the status flip, so a placement failure rolls the
   * completion back and the caller's retry re-runs the whole path.
   */
  async completeMatch(
    matchId: string,
    winnerId: string | null,
    occurredAt?: Date,
    options: {
      placements?: Array<{ userId: string; placement: number }>;
      /** How a partner ranked match ended; its partner plays settle in this transaction. */
      partnerCause?: PartnerRankedCause;
      /** No winner and no draw: everybody lost (a table every player walked out of). */
      allLost?: true;
      /** Writes made in the same transaction, first: a match only recorded once it is over never shows as a live one. */
      prepare?: (tx: TransactionSql) => Promise<void>;
    } = {},
  ): Promise<void> {
    let partner = false;
    await partnerBegin(async (tx) => {
      await options.prepare?.(tx);
      const completed = await matchesRepo.markMatchCompleted(tx, matchId, winnerId, occurredAt);
      if (!completed) {
        // Already completed/abandoned — nothing to do.
        return;
      }

      if (options.placements && options.placements.length > 0) {
        await matchPlayersRepo.setPlacementsInTx(tx, matchId, options.placements);
      }

      // A partner match settles into partner plays only: no Quizball stats for either side (bots included).
      if (completed.partner_pool) {
        partner = true;
        await settlePartnerRankedMatchSafely(tx, matchId, options.partnerCause ?? { kind: 'natural' });
        return;
      }

      // Dev matches don't contribute to aggregate stats.
      if (completed.is_dev) {
        return;
      }

      // A Party match's reward job is created with its completion (same transaction): no crash in between can leave
      // a completed match without one. Later inserts of the same job (the completion work) do nothing.
      if (completed.game_variant === 'friendly_party_quiz') {
        await (tx as unknown as typeof sql)`
          INSERT INTO party_reward_jobs (match_id, user_ids, next_attempt_at)
          SELECT ${matchId}, array_agg(user_id ORDER BY seat), now() + interval '2 minutes'
          FROM match_players WHERE match_id = ${matchId}
          HAVING count(*) > 0
          ON CONFLICT (match_id) DO NOTHING
        `;
      }

      const players = await matchPlayersRepo.listMatchPlayers(matchId, tx);
      if (players.length === 0) return;

      // A no-winner match is only a genuine DRAW when both players were present
      // and the result was tied (a level penalty shootout: winnerDecisionMethod
      // 'draw', which ranked RP scores as +10 for both — NOT as losses). When
      // fewer than 2 players are recorded (the opponent never joined / the
      // match was abandoned), winnerId is null but it is NOT a draw — the
      // ranked RP system scores those as losses, so classify them as a loss to
      // keep the W/L/D record consistent with RP instead of inflating the
      // player's draw count.
      const isRealDraw = winnerId === null && players.length >= 2 && !options.allLost;

      // Guests keep the match row (results, opponent history) but no per-mode stats.
      // Through `tx`: a pooled lookup while holding this transaction's slot can deadlock the pool.
      const usersById = await usersRepo.getByIds(players.map((player) => player.user_id), tx);
      const statRows = players.filter((player) => !usersById.get(player.user_id)?.is_guest).map((player) => {
        const isWinner = winnerId !== null && winnerId === player.user_id;
        return {
          userId: player.user_id,
          mode: completed.mode,
          wins: (isWinner ? 1 : 0) as 0 | 1,
          losses: (!isRealDraw && !isWinner ? 1 : 0) as 0 | 1,
          draws: (isRealDraw ? 1 : 0) as 0 | 1,
          lastMatchAt: completed.ended_at,
        };
      });

      await matchesRepo.recordUserModeStats(tx, statRows);
    });
    if (partner) afterPartnerSettle();
  },

  /**
   * Atomic goal write. Inserts a `match_goal_events` row (idempotent
   * via ON CONFLICT) and increments the player's goal/penalty-goal
   * counter inside the same DB transaction. Either both succeed or
   * both roll back — never partial state.
   *
   * Returns `inserted: true` only when the event row was newly
   * created; on a duplicate (e.g. a retry after a transient network
   * blip) the player totals are left untouched.
   *
   * Was on matches.repo as `incrementGoalsAndInsertEventIfMissing`;
   * moved here in the repo split so the cross-entity transaction is
   * owned by the service layer. Repos stay table-pure.
   */
  async incrementGoalsAndInsertEventIfMissing(data: {
    matchId: string;
    userId: string;
    seat: 1 | 2;
    half: 1 | 2;
    phaseKind: MatchQuestionPhaseKind;
    qIndex: number | null;
    isPenalty: boolean;
    delta: { goals?: number; penaltyGoals?: number };
  }): Promise<{ inserted: boolean; player: MatchPlayerRow | null }> {
    return sql.begin(async (tx) => {
      const inserted: MatchGoalEventRow | null = await matchEventsRepo.insertGoalEventIfMissingInTx(tx, {
        matchId: data.matchId,
        userId: data.userId,
        seat: data.seat,
        half: data.half,
        phaseKind: data.phaseKind,
        qIndex: data.qIndex,
        isPenalty: data.isPenalty,
      });
      if (!inserted) {
        return { inserted: false, player: null };
      }
      const player = await matchPlayersRepo.updatePlayerGoalTotalsInTx(
        tx,
        data.matchId,
        data.userId,
        data.delta,
      );
      return { inserted: true, player };
    }) as Promise<{ inserted: boolean; player: MatchPlayerRow | null }>;
  },

  /**
   * Changes a live Party Quiz match's saved state under its row lock: `change` gets the state as saved now (a round
   * closed or a question opened since the caller read it is kept). Null when the match is no longer active.
   */
  async updatePartyQuizState<State>(
    matchId: string,
    change: (savedState: unknown) => State,
  ): Promise<{ state: State; currentQIndex: number } | null> {
    return sql.begin(async (tx) => {
      const q = tx as unknown as typeof sql;
      const [match] = await q<Array<{ status: string; current_q_index: number; state_payload: unknown }>>`
        SELECT status, current_q_index, state_payload FROM matches WHERE id = ${matchId} FOR UPDATE
      `;
      if (!match || match.status !== 'active') return null;
      const state = change(match.state_payload);
      await q`UPDATE matches SET state_payload = ${q.json(state as unknown as Json)}, updated_at = NOW() WHERE id = ${matchId}`;
      return { state, currentQIndex: match.current_q_index };
    }) as Promise<{ state: State; currentQIndex: number } | null>;
  },

  /**
   * Closes a Party Quiz round: under the match row lock, reads the roster and the round's answers and writes the
   * resolved state. Answers are written under a share lock on the same row and only while the match is on that
   * question, so every answer is either in this read or refused. Null when the round is no longer the open one.
   */
  async closePartyQuizRound<State>(
    matchId: string,
    qIndex: number,
    nextIndex: number,
    /** Builds the closed state from the one saved under the lock (a dropout written meanwhile is kept). */
    close: (savedState: unknown) => State,
  ): Promise<{ players: MatchPlayerRow[]; answers: MatchAnswerRow[]; state: State } | null> {
    return sql.begin(async (tx) => {
      const q = tx as unknown as typeof sql;
      const [match] = await q<Array<{ status: string; current_q_index: number; state_payload: unknown }>>`
        SELECT status, current_q_index, state_payload FROM matches WHERE id = ${matchId} FOR UPDATE
      `;
      if (!match || match.status !== 'active' || match.current_q_index !== qIndex) return null;
      const players = await matchPlayersRepo.listMatchPlayers(matchId, tx);
      const answers = await q<MatchAnswerRow[]>`SELECT * FROM match_answers WHERE match_id = ${matchId} AND q_index = ${qIndex}`;
      const state = close(match.state_payload);
      await q`
        UPDATE matches
        SET state_payload = ${q.json(state as unknown as Json)}, current_q_index = ${nextIndex}, updated_at = NOW()
        WHERE id = ${matchId}
      `;
      return { players, answers, state };
    }) as Promise<{ players: MatchPlayerRow[]; answers: MatchAnswerRow[]; state: State } | null>;
  },

  /**
   * Atomic party-quiz answer write. One CTE statement inserts the answer
   * idempotently and updates the player's totals only when that insert won.
   *
   * The write deliberately stays one SQL statement instead of `sql.begin` with
   * separate INSERT/UPDATE calls. At streamer load the managed-Postgres
   * network round trips for BEGIN + two statements + COMMIT occupied every
   * app-side pool slot even though Postgres execution itself was sub-ms.
   * A single statement has the same atomicity and duplicate protection with
   * one quarter of the connection-round-trip pressure. A conflicting concurrent
   * insert may need a second, read-only statement to see the winning answer.
   */
  async recordPartyQuizAnswerIfMissing(data: {
    matchId: string;
    qIndex: number;
    userId: string;
    selectedIndex: number | null;
    isCorrect: boolean;
    timeMs: number;
    pointsEarned: number;
    answerPayload?: Json | null;
    phaseKind?: MatchQuestionPhaseKind;
    phaseRound?: number | null;
    shooterSeat?: number | null;
  }): Promise<{ inserted: boolean; answer: MatchAnswerRow | null; player: MatchPlayerRow | null; roundClosed?: boolean }> {
    try {
      let [result] = await sql<Array<{
        inserted: boolean;
        answer: MatchAnswerRow | null;
        player: MatchPlayerRow | null;
        round_open: boolean;
      }>>`
        -- Only while the match is active, this question is the open one in the saved state, and this player is not
        -- dropped. FOR SHARE: a round close or a dropout (both write this row) waits for this write, or this write sees
        -- their change and inserts nothing, so a late answer never scores after a result or a winner went out.
        WITH open_round AS (
          SELECT id FROM matches
          WHERE id = ${data.matchId} AND status = 'active' AND current_q_index = ${data.qIndex}
            AND (state_payload->'currentQuestion'->>'qIndex')::int = ${data.qIndex}
            AND NOT COALESCE(state_payload->'droppedUserIds', '[]'::jsonb) ? ${data.userId}
          FOR SHARE
        ),
        inserted_answer AS (
          INSERT INTO match_answers (
            match_id,
            q_index,
            user_id,
            selected_index,
            is_correct,
            time_ms,
            points_earned,
            answer_payload,
            phase_kind,
            phase_round,
            shooter_seat
          )
          SELECT
            ${data.matchId},
            ${data.qIndex},
            ${data.userId},
            ${data.selectedIndex},
            ${data.isCorrect},
            ${data.timeMs},
            ${data.pointsEarned},
            ${sql.json(data.answerPayload ?? {})},
            ${data.phaseKind ?? 'normal'},
            ${data.phaseRound ?? null},
            ${data.shooterSeat ?? null}
          WHERE EXISTS (SELECT 1 FROM open_round)
            AND EXISTS (
            SELECT 1
            FROM match_players
            WHERE match_id = ${data.matchId}
              AND user_id = ${data.userId}
          )
          ON CONFLICT (match_id, q_index, user_id) DO NOTHING
          RETURNING *
        ),
        updated_player AS (
          UPDATE match_players
          SET total_points = total_points + ${data.pointsEarned},
              correct_answers = correct_answers + ${data.isCorrect ? 1 : 0}
          WHERE match_id = ${data.matchId}
            AND user_id = ${data.userId}
            AND EXISTS (SELECT 1 FROM inserted_answer)
          RETURNING *
        ),
        selected_answer AS (
          SELECT * FROM inserted_answer
          UNION ALL
          SELECT ma.*
          FROM match_answers ma
          WHERE ma.match_id = ${data.matchId}
            AND ma.q_index = ${data.qIndex}
            AND ma.user_id = ${data.userId}
            AND NOT EXISTS (SELECT 1 FROM inserted_answer)
          LIMIT 1
        ),
        selected_player AS (
          SELECT * FROM updated_player
          UNION ALL
          SELECT mp.*
          FROM match_players mp
          WHERE mp.match_id = ${data.matchId}
            AND mp.user_id = ${data.userId}
            AND NOT EXISTS (SELECT 1 FROM updated_player)
          LIMIT 1
        )
        SELECT
          EXISTS (SELECT 1 FROM inserted_answer) AS inserted,
          (SELECT row_to_json(answer_row) FROM selected_answer answer_row) AS answer,
          (SELECT row_to_json(player_row) FROM selected_player player_row) AS player,
          EXISTS (SELECT 1 FROM open_round) AS round_open
      `;

      // ON CONFLICT can wait for another insert to commit without making that
      // row visible to this statement's earlier READ COMMITTED snapshot. Read
      // again only in that case; never repeat the write or increment totals.
      if (result && !result.inserted && !result.answer) {
        const [existing] = await sql<Array<{ answer: MatchAnswerRow; player: MatchPlayerRow }>>`
          SELECT row_to_json(ma) AS answer, row_to_json(mp) AS player
          FROM match_answers ma
          JOIN match_players mp ON mp.match_id = ma.match_id AND mp.user_id = ma.user_id
          WHERE ma.match_id = ${data.matchId}
            AND ma.q_index = ${data.qIndex}
            AND ma.user_id = ${data.userId}
        `;
        if (existing) result = { inserted: false, round_open: true, ...existing };
        // Nothing of this player's for this question, and the round is shut: too late, not a fault.
        else if (!result.round_open) return { inserted: false, answer: null, player: null, roundClosed: true };
      }
      if (!result?.answer || !result.player) {
        throw new AppError(
          'Party answer write returned incomplete state',
          500,
          ErrorCode.INTERNAL_ERROR,
          { matchId: data.matchId, qIndex: data.qIndex, userId: data.userId },
        );
      }
      return { inserted: result.inserted, answer: result.answer, player: result.player };
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError('Failed to record party quiz answer', 500, ErrorCode.INTERNAL_ERROR, err);
    }
  },

  /**
   * Admin/dev-only cleanup. Removes old dev matches (kept count
   * preserved as a buffer) plus any AI users that exist ONLY in
   * those cleaned matches. Returns the count of match rows deleted.
   *
   * The single CTE statement is what gives us atomicity — either
   * all 5 deletes commit or none do, no sql.begin required. Lives
   * here in the service rather than matches.repo because the
   * operation spans 5 tables (4 match tables + orphan AI users) and
   * is a lifecycle concern, not pure data access.
   *
   * Guarantees verified by tests:
   *   - Non-dev matches are never touched.
   *   - Non-AI users are never touched.
   *   - AI users that still have non-dev matches are kept.
   *   - AI users orphaned by this cleanup ARE deleted.
   *   - Dev match rows ARE cleaned across all 4 match tables.
   */
  async cleanupOldDevMatches(keep: number): Promise<number> {
    const deleted = await sql<{ id: string }[]>`
      WITH matches_to_delete AS (
        SELECT id
        FROM matches
        WHERE is_dev = true AND status IN ('completed', 'abandoned')
        ORDER BY started_at DESC
        OFFSET ${keep}
      ),
      orphaned_ai_users AS (
        SELECT DISTINCT mp.user_id
        FROM match_players mp
        JOIN users u ON u.id = mp.user_id
        WHERE mp.match_id IN (SELECT id FROM matches_to_delete)
          AND u.is_ai = true
          AND u.ai_kind IN ('ephemeral', 'auction')
          AND NOT EXISTS (
            SELECT 1 FROM match_players mp2
            WHERE mp2.user_id = mp.user_id
              AND mp2.match_id NOT IN (SELECT id FROM matches_to_delete)
          )
      ),
      del_answers AS (
        DELETE FROM match_answers WHERE match_id IN (SELECT id FROM matches_to_delete)
      ),
      del_questions AS (
        DELETE FROM match_questions WHERE match_id IN (SELECT id FROM matches_to_delete)
      ),
      del_players AS (
        DELETE FROM match_players WHERE match_id IN (SELECT id FROM matches_to_delete)
      ),
      del_matches AS (
        DELETE FROM matches WHERE id IN (SELECT id FROM matches_to_delete)
        RETURNING id
      ),
      del_ai_users AS (
        DELETE FROM users WHERE id IN (SELECT user_id FROM orphaned_ai_users)
      )
      SELECT id FROM del_matches
    `;
    return deleted.length;
  },
};
