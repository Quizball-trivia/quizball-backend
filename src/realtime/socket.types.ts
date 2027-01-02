import type { SeatMoments } from '../modules/moments/moments.constants.js';
import type { MatchEmote } from '../modules/emotes/emotes.constants.js';
import type { KarmaMatchView } from '../modules/karma/karma.service.js';
import type { AnswerCheck } from '../modules/room/games/zone-match/zone-match.answer-check.js';
import type { Flair } from '../modules/badges/badges.flair.js';
import type { AvatarCustomization } from '../modules/users/avatar-customization.js';
import type { I18nField } from '../db/types.js';
import type {
  PublicAuctionMatchState,
  PublicAuctionPlayer,
  PublicAuctionPlayerRanking,
  PublicAuctionRoundState,
  PublicAuctionSoloPickState,
} from '../modules/auction/auction-match-state.js';
import type { FormationName } from '../modules/auction/auction.types.js';
import type { FootballGridState } from '../modules/football-grid/football-grid.types.js';
import type { DuelGameId } from '../modules/duel/duel.types.js';
import type { RoomGameId } from '../modules/room/room.types.js';

export type MatchMode = 'friendly' | 'ranked';
/** The game a Ready or Start was pressed on (see lobby.schemas seenGameSchema). */
export interface LobbySeenGame {
  gameMode: LobbyGameMode;
  duelGame?: DuelGameId | null;
  roomGame?: RoomGameId | null;
  /** The room options the screen showed (`roomOptionsKey`); absent from older clients. */
  roomOptions?: string | null;
}

export type LobbyGameMode =
  | 'friendly_possession'
  | 'friendly_party_quiz'
  | 'football_grid'
  | 'auction'
  | 'ranked_sim'
  /** A friend duel of a daily mini-game; the game is LobbySettings.duelGame. Runs on duel_matches. */
  | 'duel'
  /** A 2–6 player room game; the game is LobbySettings.roomGame. Runs on room_matches. */
  | 'room_game';
/**
 * Variants backed by the `matches` table engine. Auction and duels are lobby game modes
 * but run on their own stores, so they never become match variants.
 */
export type MatchVariant = Exclude<LobbyGameMode, 'auction' | 'duel' | 'room_game'>;
export type LobbyStatus = 'waiting' | 'active' | 'closed';
export type MatchPhase =
  | 'NORMAL_PLAY'
  | 'LAST_ATTACK'
  /** @deprecated Kept for compatibility with historical data only. */
  | 'SHOT_ON_GOAL'
  | 'HALFTIME'
  | 'PENALTY_SHOOTOUT'
  | 'COMPLETED';
export type MatchPhaseKind =
  | 'normal'
  | 'last_attack'
  /** @deprecated Kept for compatibility with historical data only. */
  | 'shot'
  | 'penalty';
export type TacticalCard = 'press-high' | 'play-safe' | 'all-in';

export type GameStage =
  | 'idle'
  | 'matchmaking'
  | 'categoryBlocking'
  | 'showdown'
  | 'roundIntro'
  | 'playing'
  | 'roundResult'
  | 'roundTransition'
  | 'finalResults';

export interface LobbyMember {
  userId: string;
  username: string;
  avatarUrl: string | null;
  avatarCustomization?: AvatarCustomization | null;
  isReady: boolean;
  isHost: boolean;
  /** Account-less guest (friend rooms only); absent for members. */
  isGuest?: boolean;
  /** Season 3: frame + stamp, earned title, pin 1 (absent when switched off). */
  flair?: Flair | null;
}

export interface MatchParticipant {
  userId: string;
  username: string;
  avatarUrl: string | null;
  avatarCustomization?: AvatarCustomization | null;
  seat: number;
  rankPoints?: number;
  country?: string;
  countryCode?: string;
}

export interface LobbyState {
  lobbyId: string;
  /** Server ms when a broadcast read the room: a client drops a broadcast older than one it already applied. */
  snapshotAtMs?: number;
  mode: MatchMode;
  status: LobbyStatus;
  inviteCode: string | null;
  displayName: string;
  isPublic: boolean;
  hostUserId: string;
  settings: LobbySettings;
  members: LobbyMember[];
}

export interface LobbySettings {
  gameMode: LobbyGameMode;
  /** Set exactly when gameMode is 'duel'. */
  duelGame: DuelGameId | null;
  /** Set exactly when gameMode is 'room_game'. */
  roomGame: RoomGameId | null;
  /** The host's choices for the room game (as that game validated them); absent or null = its defaults. */
  roomOptions?: Record<string, unknown> | null;
  /** Tic Tac Toe rooms may set their own rules (rounds, turn time, answers, difficulty) on this backend. */
  gridRules?: boolean;
  /** Auction rooms with paid packs on: the paid packs the host holds (any member may buy one; only the host's count). */
  auctionPacksUnlocked?: string[];
  friendlyRandom: boolean;
  friendlyCategoryAId: string | null;
  friendlyCategoryBId: string | null;
}

export interface DraftCategory {
  id: string;
  /**
   * Full i18n object (e.g. { en, ka }) so the client can localize the category
   * name to each viewer's language. The draft payload is broadcast to a lobby
   * room that may contain players with different languages, so the name must not
   * be collapsed to a single locale server-side.
   */
  name: I18nField;
  icon: string | null;
  imageUrl: string | null;
}

export interface DraftState {
  lobbyId: string;
  categories: DraftCategory[];
  turnUserId: string;
  /**
   * Info flag: the candidates were selected with recent-category filtering
   * (recently played categories of the matched players were excluded). The
   * client just displays the categories — no client-side filtering.
   * Omitted on reconnect re-emits of an in-progress draft.
   */
  recentFilterApplied?: boolean;
}

export interface DraftOpponentDisconnectedPayload {
  lobbyId: string;
  opponentId: string;
  graceMs: number;
}

export interface DraftResumePayload {
  lobbyId: string;
}

export interface OpponentInfo {
  ballId?: string;
  /** Season 3: the bought ball, celebration and tifo the opponent wears on a 3D set (absent: the free ones). */
  items?: { ball?: string; celebration?: string; tifo?: string; moments?: SeatMoments };
  /** Season 3 Tic Tac Toe: the frame, title, badges and stadium the opponent wears. */
  flair?: Flair;
  id: string;
  username: string;
  avatarUrl: string | null;
  avatarCustomization?: AvatarCustomization | null;
  rp?: number;
  country?: string;
  countryCode?: string;
  city?: string;
  flag?: string;
  /** Opponent's favorite club (display name). Used by the showdown screen to render the club logo + primary-color chip. */
  favoriteClub?: string | null;
  /** Last few completed-match results (most recent first), e.g. ['W','L','W']. Used by the showdown form-strip. */
  recentForm?: Array<'W' | 'L' | 'D'>;
  lat?: number;
  lon?: number;
  /** Opponent's last reported connection RTT (ms), for the showdown ping pill.
   *  null/undefined when no recent reading is available. */
  pingMs?: number | null;
}

export type MatchQuestionKind =
  | 'multipleChoice'
  | 'countdown'
  | 'putInOrder'
  | 'clues';

/** Image attached to an image-MCQ. Minimal, normalized shape for the client
 *  (width/height let it reserve space and avoid layout shift). */
export interface QuestionImageDTO {
  url: string;
  width: number;
  height: number;
  aspectRatio?: string;
}

export interface MultipleChoiceQuestionDTO {
  kind: 'multipleChoice';
  id: string;
  prompt: Record<string, string>;
  options: Array<Record<string, string>>;
  image?: QuestionImageDTO;
  categoryId?: string;
  categoryName?: Record<string, string>;
  difficulty?: string;
  explanation?: string | null;
}

export interface CountdownQuestionDTO {
  kind: 'countdown';
  id: string;
  prompt: Record<string, string>;
  answerSlotCount: number;
  categoryId?: string;
  categoryName?: Record<string, string>;
  difficulty?: string;
}

export interface PutInOrderQuestionItemDTO {
  id: string;
  label: Record<string, string>;
  details?: Record<string, string> | null;
  emoji?: string | null;
}

export interface PutInOrderQuestionDTO {
  kind: 'putInOrder';
  id: string;
  prompt: Record<string, string>;
  instruction: Record<string, string>;
  direction: 'asc' | 'desc';
  items: PutInOrderQuestionItemDTO[];
  categoryId?: string;
  categoryName?: Record<string, string>;
  difficulty?: string;
}

export interface ClueItemDTO {
  type: 'text' | 'emoji';
  content: Record<string, string>;
}

export interface CluesQuestionDTO {
  kind: 'clues';
  id: string;
  prompt: Record<string, string>;
  clues: ClueItemDTO[];
  categoryId?: string;
  categoryName?: Record<string, string>;
  difficulty?: string;
}

export type GameQuestionDTO =
  | MultipleChoiceQuestionDTO
  | CountdownQuestionDTO
  | PutInOrderQuestionDTO
  | CluesQuestionDTO;

export interface MatchStartPayload {
  matchId: string;
  mode: MatchMode;
  variant: MatchVariant;
  mySeat?: number;
  opponent: OpponentInfo;
  /** Recipient's own last 3 match results (most recent first). Used by the showdown form-strip. */
  myRecentForm?: Array<'W' | 'L' | 'D'>;
  participants: MatchParticipant[];
  /** Resolved first-half category name (i18n). Lets the client skip the placeholder/flicker on the round-1 intro. */
  categoryName?: Record<string, string>;
}

export interface MatchCountdownPayload {
  matchId: string;
  seconds: number;
  startsAt: string;
  serverNow?: string;
  reason?: 'kickoff' | 'resume';
}

export type MatchUiReadyPhase = 'kickoff' | 'resume';

export type MatchStagePresencePayload = {
  matchId: string;
  stageKey: string;
};

export interface MatchWaitingForReadyPayload {
  matchId: string;
  phase: MatchUiReadyPhase;
  readyCount: number;
  totalCount: number;
  readyUserIds?: string[];
  waitingUserIds?: string[];
  forceStartsAt: string;
  serverNow?: string;
}

export interface MatchQuestionPayload {
  matchId: string;
  qIndex: number;
  total: number;
  question: GameQuestionDTO;
  playableAt?: string;
  deadlineAt: string;
  serverNow?: string;
  correctIndex?: number;
  /** Party Quiz: what a tap is held against for an instant right or wrong (`key` is the qIndex). */
  tapCheck?: AnswerCheck;
  phaseKind?: MatchPhaseKind;
  phaseRound?: number | null;
  shooterSeat?: 1 | 2 | null;
  attackerSeat?: 1 | 2 | null;
}

export interface MatchPlayAgainPayload {
  matchId: string;
}

export interface MatchOpponentAnsweredPayload {
  matchId: string;
  qIndex: number;
  questionKind: MatchQuestionKind;
  opponentTotalPoints: number;
  pointsEarned: number;
  isCorrect: boolean;
  selectedIndex: number | null;
}

export interface MatchAnswerAckPayload {
  matchId: string;
  qIndex: number;
  questionKind: MatchQuestionKind;
  selectedIndex: number | null;
  isCorrect: boolean;
  correctIndex?: number;
  myTotalPoints: number;
  oppAnswered: boolean;
  /**
   * The opponent's committed result, present whenever `oppAnswered` is true
   * and their answer is in the round cache. `match:opponent_answered` is a
   * room broadcast with no ordering guarantee against this private ack (and
   * the rejoin snapshot never replays it), so the "+N" opponent score flight
   * must be able to run from the ack alone. `opponentTotalPoints` is computed
   * exactly like the opponent's own `myTotalPoints` at their commit.
   */
  opponentPointsEarned?: number;
  opponentTotalPoints?: number;
  opponentIsCorrect?: boolean;
  opponentSelectedIndex?: number | null;
  pointsEarned: number;
  phaseKind?: MatchPhaseKind;
  phaseRound?: number | null;
  shooterSeat?: 1 | 2 | null;
  foundCount?: number;
  clueIndex?: number | null;
  cluesDisplayAnswer?: Record<string, string>;
  submittedOrderIds?: string[];
}

export interface MatchCountdownGuessAckPayload {
  matchId: string;
  qIndex: number;
  accepted: boolean;
  duplicate: boolean;
  foundCount: number;
  acceptedDisplay?: Record<string, string>;
  acceptedDisplays?: Array<Record<string, string>>;
}

export interface MatchOpponentCountdownProgressPayload {
  matchId: string;
  qIndex: number;
  opponentUserId: string;
  foundCount: number;
}

export interface MatchCluesGuessAckPayload {
  matchId: string;
  qIndex: number;
  clueIndex: number;
  revealCount: number;
}

export interface MatchRoundResultPlayer {
  selectedIndex: number | null;
  isCorrect: boolean;
  timeMs: number;
  pointsEarned: number;
  /** Points used for possession movement after applying any current-round 2x boost. */
  possessionPointsEarned?: number;
  totalPoints: number;
  foundCount?: number;
  foundAnswerIds?: string[];
  submittedOrderIds: string[];
  clueIndex?: number | null;
}

export interface MatchRoundResultDeltas {
  possessionDelta: number;
  penaltyOutcome: 'goal' | 'saved' | null;
  goalScoredBySeat: 1 | 2 | null;
  /** Seat whose possession gain was doubled by the 2× speed streak THIS round
   *  (the previous holder). null when no boost was applied. The live streak
   *  holder for the NEXT round travels in the match state payload. */
  speedStreakBoostedSeat?: 1 | 2 | null;
}

export interface MultipleChoiceRoundReveal {
  kind: 'multipleChoice';
  correctIndex: number;
}

export interface CountdownRoundReveal {
  kind: 'countdown';
  answerGroups: Array<{
    id: string;
    display: Record<string, string>;
  }>;
}

export interface PutInOrderRoundReveal {
  kind: 'putInOrder';
  correctOrder: Array<{
    id: string;
    label: Record<string, string>;
    details?: Record<string, string> | null;
    emoji?: string | null;
    sortValue: number;
  }>;
}

export interface CluesRoundReveal {
  kind: 'clues';
  displayAnswer: Record<string, string>;
}

/**
 * Discriminated union of round-reveal payloads.
 * The `kind` discriminant is the source-of-truth for question type within a
 * round result and must always match the sibling `questionKind` field on
 * {@link MatchRoundResultPayload}.
 */
export type MatchRoundReveal =
  | MultipleChoiceRoundReveal
  | CountdownRoundReveal
  | PutInOrderRoundReveal
  | CluesRoundReveal;

export interface MatchRoundResultPayload {
  matchId: string;
  qIndex: number;
  /**
   * Convenience field for quick branching by question type.
   * Must always equal `reveal.kind`; the reveal discriminant is the
   * source-of-truth for type-narrowing reveal-specific data.
   */
  questionKind: MatchQuestionKind;
  correctIndex?: number;
  /** Discriminated union — narrow via `reveal.kind` to access variant data. */
  reveal: MatchRoundReveal;
  players: Record<string, MatchRoundResultPlayer>;
  rankingOrder?: string[];
  phaseKind?: MatchPhaseKind;
  phaseRound?: number | null;
  shooterSeat?: 1 | 2 | null;
  attackerSeat?: 1 | 2 | null;
  deltas?: MatchRoundResultDeltas;
}

export interface MatchFinalResultPlayer {
  totalPoints: number;
  correctAnswers: number;
  avgTimeMs: number | null;
  goals?: number;
  penaltyGoals?: number;
}

export interface MatchStandingPayload {
  userId: string;
  rank: number;
  totalPoints: number;
  correctAnswers: number;
  avgTimeMs: number | null;
}

/**
 * Sent to the client when an achievement unlocks during a match.
 * Single source of truth lives in the achievements module so the I18nField
 * shape (`{ en, ka, ... }`) stays consistent across HTTP + socket layers.
 */
import type { AchievementUnlockPayload } from '../modules/achievements/achievements.types.js';
export type { AchievementUnlockPayload };

export interface RankedUserOutcomePayload {
  userId: string;
  oldRp: number;
  newRp: number;
  deltaRp: number;
  /** How this player's ranked settlement was scored. 'draw' = level shootout. */
  result?: 'win' | 'loss' | 'draw';
  /** Coin participation reward granted with the ranked settlement (win 700 / draw 475 / loss 250). */
  coinsAwarded?: number;
  /** Weekend League QP this result earned (win 25 / loss 10; 0 outside the
   *  Mon-Fri window or for bots) and the weekly total after it. */
  qpAwarded?: number;
  qpWeekTotal?: number;
  oldTier: string;
  newTier: string;
  placementStatus: 'unplaced' | 'in_progress' | 'placed';
  placementPlayed: number;
  placementRequired: number;
  isPlacement: boolean;
}

export interface RankedMatchOutcomePayload {
  isPlacement: boolean;
  byUserId: Record<string, RankedUserOutcomePayload>;
}

export interface MatchFinalResultsPayload {
  matchId: string;
  variant?: MatchVariant;
  winnerId: string | null;
  players: Record<string, MatchFinalResultPlayer>;
  participants?: MatchParticipant[];
  standings?: MatchStandingPayload[];
  totalQuestions?: number;
  questionResults?: Record<string, Array<'correct' | 'wrong' | null>>;
  unlockedAchievements?: Record<string, AchievementUnlockPayload[]>;
  durationMs: number;
  resultVersion: number;
  winnerDecisionMethod?: 'goals' | 'penalty_goals' | 'total_points' | 'total_points_fallback' | 'forfeit' | 'draw' | null;
  /**
   * A level penalty shootout: `winnerId` is null, `winnerDecisionMethod` is
   * 'draw', both players placed 1st, and each ranked participant settles
   * with `rankedOutcome.byUserId[id].result === 'draw'` (+10 RP, 475 coins).
   */
  isDraw?: boolean;
  cancelledNoContest?: boolean;
  totalPointsFallbackUsed?: boolean;
  rankedOutcome?: RankedMatchOutcomePayload | null;
}

export interface MatchForfeitPendingPayload {
  matchId: string;
  reason: 'reconnect_limit' | 'opponent_forfeit' | 'opponent_reconnect_limit';
  message: string;
}

export interface MatchStatePayload {
  matchId: string;
  phase: MatchPhase;
  half: 1 | 2;
  possessionDiff: number;
  /** Live 2× speed-streak holder (drives the sticky HUD badge). null = none. */
  speedStreakHolderSeat?: 1 | 2 | null;
  normalQuestionsAnsweredInHalf: number;
  attackerSeat: 1 | 2 | null;
  kickOffSeat: 1 | 2;
  goals: {
    seat1: number;
    seat2: number;
  };
  penaltyGoals: {
    seat1: number;
    seat2: number;
  };
  penaltyAttempts?: {
    seat1: Array<'goal' | 'miss'>;
    seat2: Array<'goal' | 'miss'>;
  };
  phaseKind: MatchPhaseKind;
  phaseRound: number;
  shooterSeat: 1 | 2 | null;
  halftime: {
    deadlineAt: string | null;
    uiReadyAt: string | null;
    categoryOptions: DraftCategory[];
    firstBanSeat: 1 | 2 | null;
    bans: {
      seat1: string | null;
      seat2: string | null;
    };
    /**
     * Whether this ban interlude is the second-half pick or the pre-penalty
     * pick. 'second_half_preset' means the lobby host already chose the
     * second-half category: there is no ban, `categoryOptions` holds that single
     * category, and the client shows a short reveal instead of ban cards.
     */
    purpose?: 'second_half' | 'second_half_preset' | 'penalty';
  };
  penaltySuddenDeath?: boolean;
  stateVersion?: number;
  /**
   * Raw image URLs the client should preload (optimized client-side) for
   * upcoming questions. Not sent since the Q4 image slot was retired.
   */
  preloadImageUrls?: string[];
}

export interface MatchPartyPlayerState {
  userId: string;
  totalPoints: number;
  correctAnswers: number;
  answered: boolean;
  rank: number;
  avgTimeMs: number | null;
  status: 'active' | 'dropped';
}

export interface MatchPartyStatePayload {
  matchId: string;
  totalQuestions: number;
  currentQuestionIndex: number;
  leaderUserId: string | null;
  rankingOrder: string[];
  players: MatchPartyPlayerState[];
  stateVersion: number;
}

export interface MatchOpponentDisconnectedPayload {
  matchId: string;
  opponentId: string;
  graceMs: number;
  remainingReconnects: number;
}

export interface MatchResumePayload {
  matchId: string;
  nextQIndex: number;
}

export interface MatchRejoinAvailablePayload {
  matchId: string;
  mode: MatchMode;
  variant: MatchVariant;
  opponent: OpponentInfo;
  participants: MatchParticipant[];
  graceMs: number;
  remainingReconnects: number;
}

export interface MatchPartyDropoutPayload {
  matchId: string;
  reason: 'disconnect_timeout' | 'self_forfeit';
  message: string;
}

export interface RankedSearchStartedPayload {
  durationMs: number;
}

export interface RankedMatchFoundPayload {
  lobbyId: string;
  opponent: OpponentInfo;
  /** Recipient's own last 3 match results (most recent first). */
  myRecentForm?: Array<'W' | 'L' | 'D'>;
}

export interface RankedQueueJoinPayload {
  searchMode?: 'human_first';
}

export interface WarmupTapPayload {
  tapX: number;
  tapY: number;
  tapSeq: number;
}

export interface WarmupDroppedPayload {
  clientTs: number;
  y: number;
}

export interface WarmupStatePayload {
  active: boolean;
  bounceCount: number;
  nextTurnUserId: string;
  lastTapperId: string | null;
  startedAt: number;
}

export interface WarmupTappedPayload {
  tapperId: string;
  tapX: number;
  tapY: number;
  bounceCount: number;
  nextTurnUserId: string;
}

export interface WarmupOverPayload {
  finalScore: number;
  playerBests: Record<string, number>;
  pairBest: number;
  isNewPlayerBest: Record<string, boolean>;
  isNewPairBest: boolean;
}

export interface WarmupRestartedPayload {
  firstTurnUserId: string;
}

export interface WarmupScoresPayload {
  playerBest: number;
  pairBest: number;
}

export interface AuctionStartAiMatchPayload {
  formation?: FormationName;
  locale?: 'en' | 'ka' | 'es' | 'tr' | 'ru' | 'pt' | 'de' | 'fr' | 'el' | 'it' | 'id' | 'ar';
  /** Sent again by the page on a reconnect, not pressed: it never takes the player out of a room joined meanwhile. */
  resume?: boolean;
  /** With `resume`: the search it shows, which another tab may have cancelled meanwhile. */
  searchId?: string;
}

export interface FootballGridSearchStartPayload {
  locale?: 'en' | 'ka' | 'es' | 'tr' | 'ru' | 'pt' | 'de' | 'fr' | 'el' | 'it' | 'id' | 'ar';
  /** Sent again by the page on a reconnect, not pressed: it never takes the player out of a room joined meanwhile. */
  resume?: boolean;
  /** With `resume`: the search it shows, which another tab may have cancelled meanwhile. */
  searchId?: string;
}

export interface FootballGridVersionedCommandPayload {
  matchId: string;
  commandId: string;
  expectedStateVersion: number;
}

export interface FootballGridSubmitAnswerPayload extends FootballGridVersionedCommandPayload {
  cellIndex: number;
  text: string;
  locale: 'en' | 'ka' | 'es' | 'tr' | 'ru' | 'pt' | 'de' | 'fr' | 'el' | 'it' | 'id' | 'ar';
  optionPlayerId?: string;
  /** The footballer whose suggestion line was tapped: which of two of one name is meant. */
  suggestedPlayerId?: string;
}

export interface FootballGridSearchStatePayload {
  state: 'idle' | 'searching' | 'pairing' | 'matched';
  searchId: string | null;
  queuedAt?: string;
  fallbackAt?: string;
  /** With 'idle': why the search ended by itself. 'expired' = nobody was found in time. */
  reason?: 'expired';
}

/** The ranked 1v1 queue of a room game: where this player's search stands. Never says what kind of player the opponent is. */
export interface RoomSearchStatePayload {
  state: 'idle' | 'searching' | 'found';
  searchId: string | null;
  game?: string;
  createdAt?: string;
  serverNow: string;
  matchId?: string;
  /** The other seat, for the found moment (Season 3: with its flair, absent when switched off or not read in time). */
  opponent?: { userId: string; username: string; avatarUrl: string | null; avatarCustomization: unknown; country: string | null; isGuest: boolean; flair?: Flair | null };
  /** Season 3, with `opponent`: the searcher's own flair, from the same read. */
  selfFlair?: Flair | null;
  /** A table of several seats (Football Treble): every other seat in seat order (`opponent` is the first of them). */
  opponents?: Array<{ userId: string; username: string; avatarUrl: string | null; avatarCustomization: unknown; country: string | null; isGuest: boolean; flair?: Flair | null }>;
  /** An online table while searching: how many people (this player included) would sit at its table now. A count only. */
  seated?: number;
  reason?: 'expired' | 'cancelled' | 'unavailable' | 'no_opponent' | 'offline' | 'claimed' | 'other_queue';
}

/**
 * A rated match's result for the player asking: still being worked out, no contest (nobody's rank moved), or the
 * player's own change. Nothing about the opponent beyond what the match already showed.
 */
import type { RankStakes } from '../modules/rank/rank.service.js';
export type { RankStakes };

export interface RankResultPayload {
  source: 'room' | 'grid' | 'zone' | 'auction';
  matchId: string;
  game: string;
  state: 'pending' | 'no_contest' | 'settled' | 'unrated';
  cause?: string;
  result?: 'win' | 'loss' | 'draw';
  forfeit?: boolean;
  /** Finishing place, at a table of more than two (Auction). */
  place?: number;
  /** Placement: games played of the games needed; RP and tier are shown once placed. */
  placement?: { played: number; needed: number; waiting?: number };
  placed?: boolean;
  rp?: number;
  deltaRp?: number;
  tier?: string;
  previousTier?: string;
  coins?: number;
  /** Why the result paid no coins ('daily_limit': the day's ranked coins are used up; the rank still counts). */
  coinsNote?: 'daily_limit' | 'participation' | 'forfeit' | 'held' | 'voided' | 'refused';
  /** With coinsNote 'held': coins decided and waiting for a check. */
  pendingCoins?: number;
  /** A guest's rank is provisional until an account claims it. */
  provisional?: boolean;
  /** A guest: the coins signing up would pay (held from its ranked matches, capped). */
  guestCoins?: number;
  karma?: { delta: number; score: number };
  bands?: Array<{ tier: string; minRp: number }>;
  /** Everybody's Elo after a table of more than two (Auction), best place first. `rp` once their placement games are played. */
  table?: Array<{ userId: string; place: number; deltaRp: number; rp?: number; tier?: string }>;
}

/** Zone match (Ranked 2.0 beta) queue: searching → matched (the match itself arrives as room:found). */
export interface ZoneMatchSearchStatePayload {
  state: 'idle' | 'searching' | 'matched';
  searchId: string | null;
  queuedAt?: string;
  fallbackAt?: string;
  /** The start attempt this answers (a newer screen's own id): a screen acts only on its own attempt or search. */
  attemptId?: string;
  matchId?: string;
  lobbyId?: string;
  /** 'searching' only: the searcher's last Quiz Match results (W/D/L, newest first; up to 3). */
  form?: Array<'W' | 'D' | 'L'>;
  /** 'searching' only: the searcher's favourite club (canonical catalogue id), null when none. */
  clubId?: string | null;
}

/** The zone match queue's abilities on this server: `versions` it can deal (5 = Season 3 items, picks carried). */
export interface ZoneMatchQueueInfoPayload {
  versions: number[];
}

/**
 * A rematch after `matchId`, from this player's seat: `open` (nobody has asked), `asked` (the rival has), `waiting` (this
 * player has), `closed` (not any more, whatever the reason), `matched` (both did: `nextMatchId`).
 */
export interface ZoneMatchRematchPayload {
  matchId: string;
  state: 'open' | 'asked' | 'waiting' | 'closed' | 'matched';
  nextMatchId?: string;
}

export interface FootballGridMatchFoundPayload {
  matchId: string;
  state: FootballGridState;
  series?: FootballGridSeriesInfo | null;
  opponent: OpponentInfo;
  capabilities: {
    canAddFriend: boolean;
    /** Says that canAddFriend leaves guests out: a page asks for it before offering to add someone met in a friend room. */
    guestsChecked: true;
    canChallenge: boolean;
  };
  /** What the player himself plays when he takes a square, his rival misses or he wins the board (absent: none). */
  moments?: SeatMoments;
  serverNow: string;
}

export interface FootballGridDrawRespondPayload extends FootballGridVersionedCommandPayload {
  accept: boolean;
}

import type { FootballGridSeriesInfo } from '../modules/football-grid/football-grid.types.js';
export type { FootballGridSeriesInfo };

export interface FootballGridStatePayload {
  matchId: string;
  state: FootballGridState;
  serverNow: string;
  series?: FootballGridSeriesInfo | null;
}

export interface FootballGridCommandResultPayload {
  matchId: string;
  commandId: string;
  outcome: 'correct' | 'wrong' | 'ambiguous' | 'already_used' | 'pass' | 'draw_offered' | 'draw_accepted' | 'draw_declined'
    | 'challenge_called' | 'challenge_answered' | 'challenge_picked' | 'challenge_waived';
  stateVersion: number;
  resolvedPlayerId: string | null;
  attemptId: string | null;
  duplicate: boolean;
  /**
   * With 'wrong', for the player who answered only: 'unknown_name' = the game knows no footballer by that name,
   * 'no_fit' = a footballer it knows who does not match both clues. Absent when it cannot be told (a repeated command).
   */
  reason?: 'unknown_name' | 'no_fit';
}

/** The footballer a refused answer named, as his name is written; shown to the rival over the square it was tried on. */
export interface FootballGridAttemptedName {
  name: string;
  nameKa?: string;
  nameRu?: string;
  nameEl?: string;
  nameAr?: string;
}

/** Four footballers to pick from for one cell this turn; null when the cell cannot offer four. */
export interface FootballGridOptionsPayload {
  matchId: string;
  cellIndex: number;
  turnNumber: number;
  stateVersion: number;
  options: Array<{ playerId: string; name: string; nameKa: string | null; nameRu: string | null; imageUrl: string | null }> | null;
}

/** Accepted answers of one cell of a finished board, best known first (`total` can exceed the list); null: not available. */
export interface FootballGridAnswersPayload {
  matchId: string;
  cellIndex: number;
  total: number;
  players: Array<{ playerId: string; name: string; nameKa: string | null; nameRu: string | null; nameEl: string | null; nameAr?: string | null; imageUrl: string | null }> | null;
}

/** The finished boards of a series, in order; null: not available. */
export interface FootballGridReviewPayload {
  matchId: string;
  boards: FootballGridState[] | null;
}

export interface FootballGridTurnResolvedPayload extends FootballGridStatePayload {
  actorUserId: string;
  outcome: 'correct' | 'wrong' | 'already_used' | 'pass' | 'timeout';
  cellIndex: number | null;
  resolvedPlayerId: string | null;
  /**
   * With 'wrong': who the answer named, when the game knows that footballer. Never the typed text itself (it would be
   * a way to write to the rival), and never with 'already_used' (that would name a right answer of the square).
   */
  attempted?: FootballGridAttemptedName;
}

export interface FootballGridCompletedPayload extends FootballGridStatePayload {
  terminalStateVersion: number;
  ackToken: string;
  samples: Array<{
    cellIndex: number;
    players: Array<{
      playerId: string;
      name: string;
      nameKa?: string | null;
      nameRu?: string | null;
      nameEl?: string | null;
      nameAr?: string | null;
      imageUrl: string | null;
      imageAssetKey: string | null;
    }>;
  }>;
  rewards?: {
    xp: number;
    coins: number;
    tp: number;
    eligibilityReason?: string;
    coinEligibilityReason?: string;
    tpEligibilityReason?: string;
  };
  rematch?: { seriesId: string; seriesVersion: number; eligible: boolean; expiresAt: string | null; acceptedUserIds: string[] } | null;
}

export interface FootballGridRematchStatePayload {
  seriesId: string;
  seriesVersion: number;
  status: 'pending' | 'started' | 'declined' | 'expired';
  acceptedUserIds: string[];
  expiresAt: string | null;
}

export interface AuctionSearchStartPayload {
  formation?: FormationName;
  locale?: 'en' | 'ka' | 'es' | 'tr' | 'ru' | 'pt' | 'de' | 'fr' | 'el' | 'it' | 'id' | 'ar';
  /** Sent again by the page on a reconnect, not pressed: it never takes the player out of a room joined meanwhile. */
  resume?: boolean;
  /** With `resume`: the search it shows, which another tab may have cancelled meanwhile. */
  searchId?: string;
}

export interface AuctionBidPayload {
  matchId: string;
  amount: number;
}

export interface AuctionFoldPayload {
  matchId: string;
}

export interface AuctionSoloPickSelectPayload {
  matchId: string;
  option: 'A' | 'B';
}

export type AuctionUiReadyPhase = 'round' | 'bidding' | 'reveal';

export interface AuctionUiReadyPayload {
  matchId: string;
  phase: AuctionUiReadyPhase;
  roundId: string;
  stateVersion: number;
}

export interface AuctionSearchStartedPayload {
  searchId: string;
  locale: 'en' | 'ka' | 'es' | 'tr' | 'ru' | 'pt' | 'de' | 'fr' | 'el' | 'it' | 'id' | 'ar';
  queuedUserCount: number;
  seatsNeeded: number;
  fallbackAt: string;
  queuedPlayers: AuctionQueuedPlayerSummary[];
  botCount: number;
}

export interface AuctionSearchStatusPayload {
  searchId: string;
  locale: 'en' | 'ka' | 'es' | 'tr' | 'ru' | 'pt' | 'de' | 'fr' | 'el' | 'it' | 'id' | 'ar';
  queuedUserCount: number;
  seatsNeeded: number;
  fallbackAt: string;
  queuedPlayers: AuctionQueuedPlayerSummary[];
  botCount: number;
}

export interface AuctionQueuedPlayerSummary {
  userId: string;
  displayName: string;
  /** Saved layered avatar so every waiting-room client renders the same outfit. */
  avatarCustomization?: AvatarCustomization | null;
  /** What the card over his head says while the table fills; the same facts the match state carries. */
  country?: string | null;
  favoriteClub?: string | null;
  tier?: string | null;
  rp?: number | null;
  ballId?: string | null;
}

export interface AuctionMatchBotSummary {
  seatId: string;
  displayName: string;
  /** Ms after `serverNow` when this bot pops into the lineup. Bots "arrive"
   *  at staggered, randomized moments instead of all at once, so the fill
   *  feels like a real queue. Absent (legacy) = show immediately. */
  joinDelayMs?: number;
}

export interface AuctionSearchCancelledPayload {
  searchId: string | null;
  reason: 'cancelled' | 'disconnect';
}

export interface AuctionMatchFoundPayload {
  matchId: string;
  humanUserIds: string[];
  botCount: number;
  /** The actual bot personas reserved for this match. The queue only knows a
   * count while it is filling; identities become authoritative at match
   * creation time. */
  botPlayers: AuctionMatchBotSummary[];
  locale: 'en' | 'ka' | 'es' | 'tr' | 'ru' | 'pt' | 'de' | 'fr' | 'el' | 'it' | 'id' | 'ar';
  formation: FormationName;
  /** Server clock used by clients to compensate for local clock skew. */
  serverNow: string;
  /** Absolute server time when the filled three-seat lineup may leave search. */
  lineupEndsAt: string;
  /** Absolute server time when the showdown hands over to GET READY. */
  showdownEndsAt: string;
  /** Absolute server time (ISO) the pre-match countdown ends — all clients
   *  count down to this same instant so they start in sync. */
  countdownEndsAt: string;
}

export interface AuctionMatchStartedPayload {
  matchId: string;
  locale: 'en' | 'ka' | 'es' | 'tr' | 'ru' | 'pt' | 'de' | 'fr' | 'el' | 'it' | 'id' | 'ar';
  state: PublicAuctionMatchState;
  serverNow?: string;
}

export interface AuctionStatePayload {
  matchId: string;
  state: PublicAuctionMatchState;
  stateVersion: number;
  serverNow?: string;
}

export interface AuctionRoundStartedPayload {
  matchId: string;
  round: PublicAuctionRoundState;
  stateVersion: number;
  serverNow?: string;
}

export interface AuctionWaitingForReadyPayload {
  matchId: string;
  phase: AuctionUiReadyPhase;
  roundId: string;
  stateVersion: number;
  readyCount: number;
  totalCount: number;
  readyUserIds?: string[];
  waitingUserIds?: string[];
  forceStartsAt: string;
  serverNow?: string;
}

export interface AuctionClueRevealedPayload {
  matchId: string;
  roundId: string;
  clueIndex: number;
  clue: string;
  round: PublicAuctionRoundState;
  stateVersion: number;
  serverNow?: string;
}

export interface AuctionBiddingStartedPayload {
  matchId: string;
  roundId: string;
  round: PublicAuctionRoundState;
  currentTurnSeatId: string | null;
  turnEndsAt: string | null;
  stateVersion: number;
  serverNow?: string;
}

export interface AuctionTurnStartedPayload {
  matchId: string;
  roundId: string;
  currentTurnSeatId: string;
  minBid: number;
  maxBid: number;
  turnEndsAt: string | null;
  round: PublicAuctionRoundState;
  stateVersion: number;
  serverNow?: string;
}

export interface AuctionBidAcceptedPayload {
  matchId: string;
  roundId: string;
  seatId: string;
  amount: number;
  round: PublicAuctionRoundState;
  stateVersion: number;
}

export interface AuctionFoldAcceptedPayload {
  matchId: string;
  roundId: string;
  seatId: string;
  round: PublicAuctionRoundState;
  stateVersion: number;
}

export interface AuctionTurnTimeoutPayload {
  matchId: string;
  roundId: string;
  seatId: string;
  /** A timeout is always a pass — the opener auto-buy no longer exists. */
  action: 'fold';
  round: PublicAuctionRoundState;
  stateVersion: number;
}

export interface AuctionOpponentDisconnectedPayload {
  matchId: string;
  seatId: string;
  userId: string;
  pauseUntil: string;
  graceMs: number;
  remainingReconnects: number;
  reason: 'disconnect' | 'reconnect_limit';
  serverNow?: string;
}

export interface AuctionPausedPayload {
  matchId: string;
  seatId: string;
  userId: string;
  pauseUntil: string;
  graceMs: number;
  remainingReconnects: number;
  reason: 'disconnect' | 'reconnect_limit';
  state: PublicAuctionMatchState;
  stateVersion: number;
  serverNow?: string;
}

export interface AuctionResumePayload {
  matchId: string;
  seatId: string;
  userId: string;
  reason: 'reconnected';
  state: PublicAuctionMatchState;
  stateVersion: number;
  serverNow?: string;
}

/**
 * Sent to a reconnecting player who was disconnected from a still-paused match.
 * The client shows a "rejoin" prompt and must emit `auction:rejoin` to come back
 * (mirrors ranked's match:rejoin_available handshake).
 */
export interface AuctionRejoinAvailablePayload {
  matchId: string;
  seatId: string;
  graceMs: number;
  remainingReconnects: number;
  serverNow: string;
}

/**
 * Resume "get ready" countdown after a rejoin, before the match unpauses
 * (mirrors ranked's match:countdown reason:'resume').
 */
export interface AuctionResumeCountdownPayload {
  matchId: string;
  countdownEndsAt: string;
  serverNow: string;
}

export interface AuctionPlayerForfeitedPayload {
  matchId: string;
  seatId: string;
  userId: string;
  reason: 'disconnect_timeout' | 'reconnect_limit';
  state: PublicAuctionMatchState;
  stateVersion: number;
  serverNow?: string;
}

export interface AuctionRoundRevealedPayload {
  matchId: string;
  roundId: string;
  winnerSeatId: string | null;
  winningBid: number;
  round: PublicAuctionRoundState;
  stateVersion: number;
}

export interface AuctionSquadUpdatedPayload {
  matchId: string;
  seatId: string;
  player: PublicAuctionPlayer;
  stateVersion: number;
}

export interface AuctionMatchFinishedPayload {
  matchId: string;
  rankings: PublicAuctionPlayerRanking[];
  winnerSeatId: string | null;
  state: PublicAuctionMatchState;
  stateVersion: number;
  /**
   * Coin reward granted per real-human userId for this match (win = 500, any
   * other finish = 300). Empty for AI seats / forfeiters. Each client reads its
   * own entry to show the reward animation.
   */
  coinsByUserId?: Record<string, number>;
  /**
   * Auction Points granted per real-human userId (1st = 50, 2nd = 30, 3rd = 10),
   * mirroring `coinsByUserId`. Only QUEUE matches award AP: a friendly/lobby
   * match omits the map entirely, which the client reads as "hide AP". A
   * forfeiter is present with an explicit 0 — they played, they just earned
   * nothing — so the client can distinguish that from a friendly match. Bots
   * (no real userId) never appear.
   */
  apByUserId?: Record<string, number>;
}

export interface AuctionSoloPickStartedPayload {
  matchId: string;
  soloPick: PublicAuctionSoloPickState;
  stateVersion: number;
}

export interface AuctionSoloPickSelectedPayload {
  matchId: string;
  seatId: string;
  option: 'A' | 'B';
  player: PublicAuctionPlayer;
  stateVersion: number;
}

/** Auction 2.0 (open-clock auction, simulated league). Every server event carries the full public state. */
export type Auction2StateEvent =
  | { type: 'match_started' }
  | { type: 'sync' }
  | { type: 'lot_opened' }
  | { type: 'bid'; seatId: string; amount: number }
  | { type: 'out'; seatId: string }
  | { type: 'lot_settled'; resolution: 'sold' | 'assigned' | 'unsold' }
  | { type: 'forfeit'; seatId: string }
  /** A manager's connection dropped (his seat folds for him meanwhile), and he is back. */
  | { type: 'away'; seatId: string }
  | { type: 'back'; seatId: string }
  /** The silent auction: a manager has written his number (never what it is). */
  | { type: 'sealed'; seatId: string }
  /** A friendly table's host set how fast the league plays. */
  | { type: 'speed'; speed: number }
  | { type: 'tournament_started' }
  | { type: 'finished' };

export interface Auction2StatePayload {
  matchId: string;
  state: import('../modules/auction/v2/auction2.public.js').PublicAuction2MatchState;
  stateVersion: number;
  serverNow: string;
  event: Auction2StateEvent;
  /** Only on a sync to one socket: that manager's own formation and tactic, hidden from the table until revealed. */
  own?: { formation: string; tactic: import('../modules/auction/auction.types.js').AuctionTactic | null; tacticReady: boolean; formationReady?: boolean; nextTactic?: import('../modules/auction/auction.types.js').AuctionTactic | null; lineup?: { formation: string; order: string[] } | null; /** His pick in the January window: absent = none yet, null = he signs nobody. */ transfer?: { inId: string; outId: string } | null; /** The number he wrote in the silent auction now open. */ sealed?: { lotId: string; amount: number }; /** What he may send to the room: the free faces and the emotes he has bought. */ emotes?: string[] };
}

/** What changed since `fromVersion`: applies only to that version; a page with any other asks for a sync. */
export interface Auction2PatchPayload {
  matchId: string;
  fromVersion: number;
  stateVersion: number;
  serverNow: string;
  event: Auction2StateEvent;
  ops: import('../modules/auction/v2/auction2.patch.js').StatePatchOp[];
}

/** A reaction sent to the room, shown at the sender's seat. */
export interface Auction2ReactionPayload {
  matchId: string;
  seatId: string;
  kind: import('../modules/auction/v2/auction2.constants.js').Auction2Reaction;
  at: string;
}

export interface Auction2ReactPayload {
  matchId: string;
  kind: string;
}

export interface Auction2SpeedPayload {
  matchId: string;
  speed: 1 | 2 | 3;
}

export interface Auction2FinishedPayload {
  matchId: string;
  /** This player's final rank (1 = champion). */
  rank: number;
  coins: number;
  /** Auction Points earned; null when the match awards none (friendly table). */
  auctionPoints: number | null;
  /** What it paid is not known yet (the result could not be saved so far): sent again once it is. */
  payoutPending?: boolean;
  /** Why it paid no coins, when that is known: a guest, a friendly room, he quit, or today's ranked coins are used up. */
  coinsReason?: 'guest' | 'friendly' | 'left' | 'daily_limit';
}

export interface Auction2BidPayload {
  matchId: string;
  lotId: string;
  amount: number;
  /** Said by a screen that shows the silent auction: there the amount is his one number, not a raise. */
  sealed?: true;
}

export interface Auction2LotActionPayload {
  matchId: string;
  lotId: string;
}

/** The last deal: which of his two cards the last manager of a line takes. */
export interface Auction2DealPayload {
  matchId: string;
  lotId: string;
  pick: 'named' | 'mystery';
}

export interface Auction2MatchRefPayload {
  matchId: string;
}

/** Ranked: the manager whose turn it is blocks one of the packs on the table. */
export interface Auction2BanPackPayload {
  matchId: string;
  slug: string;
}

export interface Auction2FormationPayload {
  matchId: string;
  formation: '4-3-3' | '4-4-2' | '3-5-2';
  ready?: boolean;
}

export interface Auction2LineupPayload {
  matchId: string;
  formation: import('../modules/auction/auction.types.js').FormationName;
  order: string[];
}

export interface Auction2TacticPayload {
  matchId: string;
  tactic: 'balanced' | 'counter' | 'aggressive' | 'manager';
  ready: boolean;
}

export interface Auction2TransferPayload {
  matchId: string;
  choice: { inId: string; outId: string } | null;
}

export interface AuctionErrorPayload {
  code: string;
  message: string;
  meta?: Record<string, unknown>;
}

export interface PresenceOnlineCountPayload {
  onlineUsers: number;
}

export type SessionStateKind =
  | 'IDLE'
  | 'IN_QUEUE'
  | 'IN_WAITING_LOBBY'
  | 'IN_ACTIVE_MATCH'
  | 'CORRUPT_MULTI_STATE';

export interface SessionStatePayload {
  state: SessionStateKind;
  /** A `matches` row only; a friend duel is reported in `activeDuel`, never here. */
  activeMatchId: string | null;
  waitingLobbyId: string | null;
  primaryLobbyStatus: 'waiting' | 'active' | null;
  /** The live duel of the user's active duel room (its activity; the room itself is waitingLobbyId). */
  activeDuel: { matchId: string; lobbyId: string; game: DuelGameId } | null;
  queueSearchId: string | null;
  openLobbyIds: string[];
  resolvedAt: string;
}

export interface SessionBlockedPayload {
  reason:
    | 'ACTIVE_MATCH'
    | 'TRANSITION_IN_PROGRESS'
    | 'INVALID_INVITE'
    | 'LOBBY_NOT_FOUND'
    | 'LOBBY_GAME_STARTED'
    | 'LOBBY_ENDED'
    | 'QUEUE_UNAVAILABLE';
  message: string;
  operation?: string;
  /** Not refused over another game: this player's match is being set up right now. Ask again in a moment. */
  matchStarting?: boolean;
  stateSnapshot: SessionStatePayload;
}

export type LobbyCreateResult =
  | {
      ok: true;
      lobbyId: string | null;
      inviteCode: string | null;
      correlationId: string;
    }
  | {
      ok: false;
      code:
        | 'CAPABILITY_REQUIRED'
        | 'GAME_NEEDS_RELOAD'
        | 'LOBBY_GUEST_LIMIT'
        | 'LOBBY_MODE_REQUIRES_ACCOUNT'
        | 'RATE_LIMITED'
        | 'ALREADY_IN_LOBBY'
        | 'GRID_UNAVAILABLE'
        | 'DUEL_UNAVAILABLE'
        | 'ROOM_GAME_UNAVAILABLE'
        | 'TRANSITION_IN_PROGRESS'
        | 'INVALID_LOBBY_CREATE'
        | 'LOBBY_CREATE_ERROR'
        // Read-only database pool (INC-2026-07-29); always retryable.
        | 'DB_WRITE_OUTAGE';
      message: string;
      retryable: boolean;
      correlationId: string;
      stateSnapshot?: SessionStatePayload;
    };

/** Why an invite join could not use the room: open (refused by its rules), mid-game, ended, or no such room. */
export interface LobbyJoinRoomInfo {
  roomState: 'open' | 'in_progress' | 'ended' | 'unknown';
  gameMode: string | null;
  duelGame: string | null;
  /** The room game of a room-game room, so "start your own" opens the same game. */
  roomGame: string | null;
  hostNickname: string | null;
}

export type LobbyJoinByCodeResult =
  | {
      ok: true;
      lobbyId: string;
      inviteCode: string;
      alreadyMember: boolean;
      correlationId: string;
    }
  | {
      ok: false;
      code:
        | 'CAPABILITY_REQUIRED'
        | 'GAME_NEEDS_RELOAD'
        | 'LOBBY_GUEST_LIMIT'
        | 'LOBBY_MODE_REQUIRES_ACCOUNT'
        | 'RATE_LIMITED'
        | 'ALREADY_IN_LOBBY'
        | 'LOBBY_NOT_FOUND'
        | 'LOBBY_GAME_STARTED'
        | 'LOBBY_ENDED'
        | 'LOBBY_FULL'
        | 'LOBBY_KICKED'
        | 'TRANSITION_IN_PROGRESS'
        | 'INVALID_INVITE'
        | 'LOBBY_JOIN_ERROR';
      message: string;
      retryable: boolean;
      correlationId: string;
      stateSnapshot?: SessionStatePayload;
      room?: LobbyJoinRoomInfo;
    };

export type LobbyTransferHostResult =
  | { ok: true }
  | { ok: false; code: 'NOT_IN_LOBBY' | 'NOT_HOST' | 'LOBBY_NOT_WAITING' | 'NOT_FRIENDLY' | 'NOT_MEMBER' | 'MEMBER_AWAY' | 'SAME_USER' | 'RATE_LIMITED' | 'LOBBY_BUSY' | 'TRANSFER_FAILED' | 'EXPIRED'; message: string };

export type LobbyKickResult =
  | { ok: true }
  | { ok: false; code: 'NOT_IN_LOBBY' | 'NOT_HOST' | 'LOBBY_NOT_WAITING' | 'NOT_FRIENDLY' | 'NOT_MEMBER' | 'SAME_USER' | 'RATE_LIMITED' | 'LOBBY_BUSY' | 'KICK_FAILED'; message: string };

export type LobbyLeaveResult =
  | {
      ok: true;
      lobbyId: string | null;
      closed: boolean;
      correlationId: string;
    }
  | {
      ok: false;
      code: 'LOBBY_BUSY' | 'LOBBY_ACTIVE' | 'TRANSITION_IN_PROGRESS' | 'LOBBY_LEAVE_ERROR';
      message: string;
      retryable: boolean;
      correlationId: string;
      stateSnapshot?: SessionStatePayload;
    };

export interface LobbyChallengeUser {
  id: string;
  username: string;
  avatarUrl: string | null;
  avatarCustomization?: AvatarCustomization | null;
}

export interface LobbyChallengeInvitePayload {
  invitationId: string;
  lobbyId: string;
  inviteCode: string;
  fromUser: LobbyChallengeUser;
  expiresAt: string;
  gameMode: LobbyGameMode;
}

export interface LobbyChallengeCreatedPayload {
  invitationId: string;
  lobbyId: string;
  inviteCode: string;
  toUserId: string;
  gameMode: LobbyGameMode;
}

export interface LobbyChallengeStatusPayload {
  invitationId: string;
  status: 'accepted' | 'declined' | 'canceled' | 'expired';
  toUserId: string;
  lobbyId?: string;
  inviteCode?: string;
}

export interface MatchCluesAnswerGuessPayload {
  kind: 'guess';
  matchId: string;
  qIndex: number;
  guess: string;
  timeMs: number;
}

export interface MatchCluesAnswerGiveUpPayload {
  kind: 'giveUp';
  matchId: string;
  qIndex: number;
  giveUp: true;
  timeMs: number;
}

export type MatchCluesAnswerPayload =
  | MatchCluesAnswerGuessPayload
  | MatchCluesAnswerGiveUpPayload;

export interface DuelSeatPayload {
  seat: 0 | 1;
  userId: string;
  username: string;
  avatarUrl: string | null;
  avatarCustomization: AvatarCustomization | null;
  isGuest: boolean;
  ready: boolean;
  /** False while the seat has no socket (after the disconnect debounce). */
  connected: boolean;
  /** Absence the seat may still spend in this match before a disconnection forfeits it. */
  absenceBudgetMs: number;
}

export type DuelStatus = 'ready' | 'countdown' | 'active' | 'paused' | 'completed' | 'cancelled';

export interface DuelResultPayload {
  scores: [number, number];
  winnerSeat: 0 | 1 | null;
  reason: 'score' | 'forfeit' | 'idle' | 'disconnect' | 'cancelled';
  /** The seat that forfeited or went idle. */
  leftSeat: 0 | 1 | null;
}

/** A full snapshot: everything any duel screen needs, so a resync rebuilds it. */
export interface DuelStatePayload {
  matchId: string;
  lobbyId: string | null;
  game: DuelGameId;
  stateVersion: number;
  status: DuelStatus;
  phaseToken: number;
  phaseDeadlineAt: string | null;
  serverNow: string;
  mySeat: 0 | 1;
  seats: DuelSeatPayload[];
  /** Game view for this seat (engine-defined); null until the match is active. */
  view: unknown;
  /** While paused: the phase that resumes when every seat is back (phaseDeadlineAt is then the reconnect deadline). */
  pausedFrom: 'countdown' | 'active' | null;
  result: DuelResultPayload | null;
}

export interface RoomFoundPayload {
  matchId: string;
  game: RoomGameId;
  lobbyId: string | null;
  /** On a start: database time just before the match was created (a "no live seat" read older than this is stale). */
  startedAt?: number;
}

/** Database time of the read behind a room:active / room:sitting_out answer. */
export interface RoomPointerMeta {
  asOf: number;
}

/** Built by roomService.snapshot (allow-listed per viewer). */
export type RoomStatePayload = Record<string, unknown> & { matchId: string; stateVersion: number; serverNow: string };

export interface DuelFoundPayload {
  matchId: string;
  game: DuelGameId;
  lobbyId: string | null;
}

export interface DuelCommandResultPayload {
  matchId: string;
  commandId: string;
  ok: boolean;
  code?: string;
}

export interface ClientToServerEvents {
  'presence:idle': (data: { idle: boolean }) => void;
  'friends:command': (command: import('./friend-chat.types.js').FriendsCommand, ack: (result: import('./friend-chat.types.js').FriendsResult) => void) => void;
  'wl:subscribe': (
    data: { tournament_id: string; role: 'player' | 'spectator'; last_seq?: number },
    ack?: (result: {
      ok: boolean;
      reason?: 'not_entered' | 'not_found' | 'invalid';
      seq?: number;
      head?: number;
      resume_granted?: boolean;
      snapshot?: import('../modules/weekend-league/wl-live-engine.js').WlSubscribeSnapshot | null;
    }) => void
  ) => void;
  'wl:unsubscribe': () => void;
  'wl:answer': (
    data: { tournament_id: string; attempt_id: string; answer: unknown },
    ack?: (result:
      /** carry: money-drop only — the amount that survived this question. */
      | { accepted: true; correct: boolean; points: number; elapsedMs: number; carry?: number }
      | { accepted: false; reason: 'closed' | 'not_participant' | 'duplicate' | 'unknown_attempt' | 'invalid' | 'wrong' | 'unsure' | 'later' | 'locked'; lock_ms?: number; /** Only a part of a club's name: ask the player for all of it. */ ask?: 'full_name' }
    ) => void
  ) => void;
  'lobby:resync': () => void;
  'lobby:auction_rematch': (matchId: string, ack: (inviteCode: string | null) => void) => void;
  'lobby:create': (
    data: {
      mode: MatchMode;
      isPublic?: boolean;
      gameMode?: 'football_grid' | 'auction' | 'duel' | 'room_game';
      /** Required with gameMode 'duel'. */
      duelGame?: DuelGameId;
      /** Required with gameMode 'room_game'. */
      roomGame?: RoomGameId;
      /** Asked again by the page, not by the player: never ends a search or room started since. */
      automatic?: boolean;
      correlationId?: string;
    },
    ack?: (result: LobbyCreateResult) => void
  ) => void;
  'lobby:invite_friend': (data: { toUserId: string; existingLobbyId: string }) => void;
  'lobby:challenge': (data: { toUserId: string; requireIdle?: boolean; gameMode?: 'friendly_possession' | 'friendly_party_quiz' | 'football_grid' }) => void;
  'lobby:challenge_accept': (data: { invitationId: string }) => void;
  'lobby:challenge_decline': (data: { invitationId: string }) => void;
  'lobby:join_by_code': (
    data: { inviteCode: string; automatic?: boolean; correlationId?: string },
    ack?: (result: LobbyJoinByCodeResult) => void
  ) => void;
  'lobby:leave': (data?: { correlationId?: string; lobbyId?: string }, ack?: (result: LobbyLeaveResult) => void) => void;
  'lobby:ready': (data: { ready: boolean; seen?: LobbySeenGame }) => void;
  'lobby:update_settings': (data: {
    lobbyId?: string;
    gameMode: LobbyGameMode;
    /** Required with gameMode 'duel'; omitted or null otherwise. */
    duelGame?: DuelGameId | null;
    /** Required with gameMode 'room_game'; omitted or null otherwise. */
    roomGame?: RoomGameId | null;
    friendlyRandom?: boolean;
    friendlyCategoryAId?: string | null;
    friendlyCategoryBId?: string | null;
    isPublic?: boolean;
  }) => void;
  /** Host only, room-game rooms: the game's options (null = back to its defaults). Changing them un-readies everyone. */
  'lobby:room_options': (data: { lobbyId?: string; options: Record<string, unknown> | null }) => void;
  /** Host only, waiting friend rooms: hand the host role to another member who is here. */
  'lobby:transfer_host': (data: { lobbyId?: string; toUserId: string; deadlineAt?: number }, ack?: (result: LobbyTransferHostResult) => void) => void;
  /** Host only, waiting friend rooms: remove another member, who cannot rejoin unless the host invites them again. */
  'lobby:kick': (data: { lobbyId?: string; userId: string }, ack?: (result: LobbyKickResult) => void) => void;
  /** A member (not the host) of an Auction room asks the host to unlock a paid pack. */
  'lobby:auction_pack_ask': (data: { lobbyId?: string; pack: string }, ack?: (reply: { result: 'sent' | 'wait' | 'refused' }) => void) => void;
  'lobby:start': (data?: { lobbyId?: string; seen?: LobbySeenGame; locale?: 'en' | 'ka' | 'es' | 'tr' | 'ru' | 'pt' | 'de' | 'fr' | 'el' | 'it' | 'id' | 'ar' }) => void;
  'ranked:queue_join': (data?: RankedQueueJoinPayload) => void;
  'ranked:queue_leave': () => void;
  'auction:start_ai_match': (data?: AuctionStartAiMatchPayload) => void;
  /** Guest "Play now" (public Auction page): anonymous table against bots, no rewards. */
  'auction:practice_bot_start': (data?: AuctionStartAiMatchPayload) => void;
  'auction:search_start': (data?: AuctionSearchStartPayload) => void;
  'auction:search_cancel': (data?: { searchId: string }) => void;
  'auction:bid': (data: AuctionBidPayload) => void;
  'auction2:bid': (data: Auction2BidPayload) => void;
  'auction2:out': (data: Auction2LotActionPayload) => void;
  'auction2:deal': (data: Auction2DealPayload) => void;
  'auction2:ban_pack': (data: Auction2BanPackPayload) => void;
  'auction2:formation': (data: Auction2FormationPayload) => void;
  'auction2:tactic': (data: Auction2TacticPayload) => void;
  'auction2:transfer': (data: Auction2TransferPayload) => void;
  'auction2:lineup': (data: Auction2LineupPayload) => void;
  'auction2:sync': (data?: { matchId?: string; patches?: true }) => void;
  'auction2:forfeit': (data: Auction2MatchRefPayload) => void;
  'auction2:react': (data: Auction2ReactPayload) => void;
  'auction2:speed': (data: Auction2SpeedPayload) => void;
  'auction:fold': (data: AuctionFoldPayload) => void;
  'auction:solo_pick_select': (data: AuctionSoloPickSelectPayload) => void;
  'auction:ui_ready': (data: AuctionUiReadyPayload) => void;
  'auction:forfeit': (data: { matchId: string }) => void;
  // Client opts in to rejoin a paused match it was disconnected from (after
  // receiving auction:rejoin_available). This opt-in IS the readiness signal:
  // the server re-attaches the socket and runs the resume "get ready" countdown.
  'auction:rejoin': (data: { matchId: string }) => void;
  'duel:ready': (data: { matchId: string; locale?: string }) => void;
  'duel:command': (data: { matchId: string; commandId: string; command: unknown }) => void;
  'duel:resync': (data: { matchId: string; locale?: string }) => void;
  'duel:forfeit': (data: { matchId: string; commandId: string }) => void;
  /** `games`: the room games this client can draw (needed for every game newer than the first). */
  'room:ready': (data: { matchId: string; locale?: string; games?: string[] }) => void;
  'room:command': (data: { matchId: string; commandId: string; command: unknown }) => void;
  'room:resync': (data: { matchId: string; locale?: string; games?: string[] }) => void;
  'room:leave': (data: { matchId: string; commandId: string }) => void;
  /** What the player is doing this moment (a category under the finger, a number being typed), for the rival's screen. */
  'room:signal': (data: { matchId: string; signal: import('./services/room-signals.service.js').RoomSignal }) => void;
  /** A refused answer the player says was right (word games); stored for review, never answered. */
  'room:report': (data: { matchId: string; round: number; text: string }) => void;
  /** Where the player stands in their room's match: answered with room:active + room:sitting_out. */
  'room:pointer': () => void;
  'room:search_start': (data: { game: string; searchId: string; locale?: string; resume?: boolean }) => void;
  'room:search_cancel': (data: { searchId: string | null }) => void;
  'room:search_sync': () => void;
  'rank:preview_get': (data: { source: 'room' | 'grid'; matchId: string }) => void;
  /** The asker's own result of a rated match: answered with rank:result. */
  'rank:result_get': (data: { source: 'room' | 'grid' | 'auction'; matchId: string }) => void;
  /** What a rated match is worth to the asker, for the versus screen: answered with rank:stakes. */
  'karma:get': (data: { source: 'room' | 'grid' | 'auction'; matchId: string }) => void;
  'karma:vote_start': (data: { source: 'room' | 'grid' | 'auction'; matchId: string }) => void;
  'karma:vote': (data: { source: 'room' | 'grid' | 'auction'; matchId: string; yes: boolean }) => void;
  /** The emotes the asker may send in this ranked match: answered with match:emotes. */
  'match:emotes_get': (data: { source: 'room' | 'grid'; matchId: string }) => void;
  'match:emote_send': (data: { source: 'room' | 'grid'; matchId: string; kind: MatchEmote }) => void;
  'rank:stakes_get': (data: { source: 'room' | 'grid' | 'auction'; matchId: string }) => void;
  /** The asker's own standing in a game: answered with rank:me. */
  'rank:me_get': (data: { game: string }) => void;
  'grid:search_start': (data?: FootballGridSearchStartPayload) => void;
  /** `attemptId`: the screen's id for this start (older screens send nothing). */
  'zone:search_start': (data?: { attemptId: string; resume?: boolean }) => void;
  /** Which zone match versions this server's queue deals (answered with one zone:queue_info). */
  'zone:queue_info': () => void;
  /** `searchId` '*': whatever search the user has — or, with `attemptId`, only that attempt's. */
  'zone:search_cancel': (data: { searchId: string; attemptId?: string }) => void;
  /** A searching screen that reconnected: where its search stands (answered with one zone:search_state). */
  'zone:search_sync': (data: { searchId?: string | null; attemptId?: string }) => void;
  /** Full time of a queue match: can the same two play again (`look`), I want to (`ask`), I'm off (`leave`). */
  'zone:rematch': (data: { matchId: string; action: 'look' | 'ask' | 'leave' }) => void;
  /** Guest "Play now" (public Tic Tac Toe page): immediate bot pairing, no queue, no rewards. */
  'grid:practice_bot_start': (data?: FootballGridSearchStartPayload) => void;
  'grid:search_cancel': (data: { searchId: string }) => void;
  'grid:match_found_ack': (data: FootballGridVersionedCommandPayload) => void;
  'grid:client_ready': (data: FootballGridVersionedCommandPayload) => void;
  'grid:submit_answer': (data: FootballGridSubmitAnswerPayload) => void;
  'grid:pass': (data: FootballGridVersionedCommandPayload) => void;
  'grid:draw_offer': (data: FootballGridVersionedCommandPayload) => void;
  'grid:draw_respond': (data: FootballGridDrawRespondPayload) => void;
  'grid:challenge_call': (data: FootballGridVersionedCommandPayload) => void;
  'grid:challenge_answer': (data: FootballGridVersionedCommandPayload & { picks: Array<number | null> }) => void;
  /** "Prove it", one answer at a time: `question` is the next one, `pick` its option index. */
  'grid:challenge_pick': (data: FootballGridVersionedCommandPayload & { question: number; pick: number }) => void;
  'grid:challenge_waive': (data: FootballGridVersionedCommandPayload) => void;
  'grid:resync': (data: { matchId: string }) => void;
  'grid:completed_ack': (data: { matchId: string; terminalStateVersion: number; ackToken: string }) => void;
  'grid:forfeit': (data: FootballGridVersionedCommandPayload & { onlyIfUnopened?: boolean; searchId?: string }) => void;
  'grid:options_request': (data: { matchId: string; cellIndex: number }) => void;
  'grid:answers_request': (data: { matchId: string; cellIndex: number }) => void;
  'grid:review_request': (data: { matchId: string }) => void;
  'grid:report_missing_answer': (data: { attemptId: string }) => void;
  'grid:rematch_accept': (data: { matchId: string; commandId: string; expectedSeriesVersion: number }) => void;
  'grid:rematch_decline': (data: { matchId: string; expectedSeriesVersion: number }) => void;
  'grid:presence_heartbeat': (data: { matchId: string }) => void;
  'draft:rejoin': (data?: { lobbyId?: string }) => void;
  'draft:ui_ready': (data?: { lobbyId?: string; turnUserId?: string; banCount?: number }) => void;
  'draft:ban': (data: { categoryId: string; lobbyId?: string }) => void;
  'match:answer': (data: { matchId: string; qIndex: number; selectedIndex: number | null; timeMs: number }) => void;
  'match:countdown_guess': (data: { matchId: string; qIndex: number; guess: string }) => void;
  'match:put_in_order_answer': (data: { matchId: string; qIndex: number; orderedItemIds: string[]; timeMs: number }) => void;
  'match:clues_answer': (data: MatchCluesAnswerPayload) => void;
  'match:halftime_ban': (data: { matchId: string; categoryId: string }) => void;
  'match:halftime_ui_ready': (data: { matchId: string }) => void;
  'match:kickoff_ui_ready': (data: { matchId: string }) => void;
  'match:resume_ui_ready': (data: { matchId: string }) => void;
  'match:presence_heartbeat': (data: MatchStagePresencePayload) => void;
  'match:stage_ready': (data: MatchStagePresencePayload) => void;
  'match:visibility_signal': (data: { matchId: string; signal: 'hidden' | 'visible' | 'blur' | 'focus' | 'pagehide' }) => void;
  'match:leave': (data?: { matchId?: string }) => void;
  'match:rejoin': (data?: { matchId?: string }) => void;
  'match:forfeit': (data?: { matchId?: string }) => void;
  'match:play_again': (data: MatchPlayAgainPayload) => void;
  'match:final_results_ack': (data: { matchId: string; resultVersion: number }) => void;
  'match:ready_for_next_question': (data: { matchId: string; qIndex: number }) => void;
  'match:question_revealed': (data: { matchId: string; qIndex: number }) => void;
  'connection:ping': (
    data: { sentAt: number },
    ack?: (result: { sentAt: number; serverNow: string; zoneLateMs?: number }) => void
  ) => void;
  // Client reports its own measured RTT so the opponent can be shown this
  // player's ping (the server doesn't otherwise know it). Stored per-user with
  // a short TTL; surfaced as opponentInfo.pingMs on the match/showdown payload.
  'connection:rtt': (data: { rttMs: number }) => void;
  'warmup:tap': (data: WarmupTapPayload) => void;
  'warmup:dropped': (data: WarmupDroppedPayload) => void;
  'warmup:restart': () => void;
  'warmup:get_scores': () => void;
  'dev:quick_match': (data?: { skipTo?: 'halftime' | 'last_attack' | 'shot' | 'penalties' | 'penalty_ban' | 'second_half' }) => void;
  'dev:skip_to': (data: { matchId: string; target: 'halftime' | 'last_attack' | 'shot' | 'penalties' | 'penalty_ban' | 'second_half' }) => void;
  'dev:pause_match': (data: { matchId: string }) => void;
  'dev:resume_match': (data: { matchId: string }) => void;
}

/**
 * Internal events forwarded by the Socket.IO Redis adapter between Railway
 * replicas. Keep these separate from client events: browsers must never be
 * able to impersonate another replica.
 */
export interface InterServerEvents {
  'match:ui_ready_ack': (
    userId: string,
    matchId: string,
    phase: MatchUiReadyPhase,
  ) => void;
  'match:next_question_ack': (userId: string, matchId: string, qIndex: number) => void;
  'grid:socket_transition': (
    payload: import('./football-grid-socket-transition.js').FootballGridSocketTransitionPayload,
  ) => void;
  'lobby:sockets_left': (
    payload: import('./services/lobby-membership.helpers.js').LobbySocketsLeftPayload,
  ) => void;
  /** Who sees a Kick Off category, or whether it is on, was changed: the catalog in memory is old. */
  'zone:categories_changed': () => void;
  /** Kick Off bot seats a stopping server let go of: the others take them over at once. */
  'zone:bots_released': (
    seats: Array<{ matchId: string; botUserId: string }>,
  ) => void;
}

export interface ErrorPayload {
  code: string;
  message: string;
  meta?: Record<string, unknown>;
}

/**
 * Broadcast whenever the server's read-only DB breaker changes state, and sent
 * to each socket on connect so a client joining mid-outage learns immediately.
 * Built purely from the in-memory breaker snapshot — no DB access.
 */
export interface SystemStatusPayload {
  /** True while writes are paused (the read-only breaker is latched). */
  degraded: boolean;
  /** Machine reason for the degradation, or null when healthy. */
  reason: 'db_write_outage' | null;
  /** Whether ranked matchmaking joins are being accepted right now. */
  matchmaking: 'available' | 'paused';
  /** Epoch ms the current outage began, or null when healthy. */
  sinceMs: number | null;
  /** Server clock at emit time, so clients can reason about skew. */
  serverTimeMs: number;
}

export interface ForceLogoutPayload {
  reason: 'account_deleted' | 'admin_revoked' | 'banned' | 'guest_expired';
}

export interface NotificationPayload {
  id: string;
  type: string;
  title: Record<string, string>;
  body: Record<string, string> | null;
  data: Record<string, unknown>;
  readAt: string | null;
  createdAt: string;
}

export interface NotificationUnreadCountPayload {
  unreadCount: number;
}

/**
 * Weekend League outbox events. Every payload carries the tournament id it
 * is scoped to, the tournament-scoped seq (clients dedup + gap-detect on
 * it) and serverNowAtEmit (regenerated on every physical emission —
 * transport metadata, not event identity). Type-specific fields are carried
 * in the payload and narrow on `type`.
 */
interface WlEventBase {
  tournamentId: string;
  seq: number;
  serverNowAtEmit: number;
  spectator?: boolean;
  [key: string]: unknown;
}

export interface WlPhaseEventPayload extends WlEventBase {
  type: 'phase';
  from?: string | null;
  to?: string;
}
export interface WlDispatchEventPayload extends WlEventBase { type: 'dispatch' }
export interface WlClueRevealEventPayload extends WlEventBase { type: 'clue_reveal' }
export interface WlRevealEventPayload extends WlEventBase { type: 'reveal' }
export interface WlVoidEventPayload extends WlEventBase { type: 'void' }
export interface WlGameResultEventPayload extends WlEventBase { type: 'game_result' }
export interface WlFinalResultEventPayload extends WlEventBase {
  type: 'final_result';
  champion_user_id?: string | null;
  final_played?: boolean;
}
export interface WlCancellationEventPayload extends WlEventBase { type: 'cancellation' }

export type WlEventPayload =
  | WlPhaseEventPayload | WlDispatchEventPayload | WlClueRevealEventPayload
  | WlRevealEventPayload | WlVoidEventPayload | WlGameResultEventPayload
  | WlFinalResultEventPayload | WlCancellationEventPayload;

/** A typed Tic Tac Toe answer is being live-checked. `typed` is the mover's own text; a rival always gets null. */
export interface GridCheckingPayload {
  startedAt: string;
  matchId: string;
  actorUserId: string;
  cellIndex: number;
  typed: string | null;
  turnNumber: number;
  stateVersion: number;
  until: string;
}

export interface WlSkyLatePayload {
  tournamentId: string;
  attempt_id: string;
  typed: string;
  result: 'right' | 'wrong' | 'unsure';
  /** What the answer is worth, and how much of it is new (a better answer may have been counted already). */
  points: number;
  added: number;
  elapsedMs: number;
  answer_id?: string;
  sky?: { name: Record<string, string>; tier: number };
}

export interface ServerToClientEvents {
  'friends:changed': (event: { friendId: string; read?: boolean }) => void;
  'error': (data: ErrorPayload) => void;
  /** A Freecroco socket's partner session ended (blocked, replaced, expired); the socket closes right after. */
  'partner:session_ended': (data: { reason: string }) => void;
  'wl:phase': (data: WlPhaseEventPayload) => void;
  'wl:dispatch': (data: WlDispatchEventPayload) => void;
  'wl:clue_reveal': (data: WlClueRevealEventPayload) => void;
  'wl:reveal': (data: WlRevealEventPayload) => void;
  'wl:void': (data: WlVoidEventPayload) => void;
  'wl:game_result': (data: WlGameResultEventPayload) => void;
  'wl:final_result': (data: WlFinalResultEventPayload) => void;
  'wl:cancellation': (data: WlCancellationEventPayload) => void;
  /** To one player: what became of an answer that was checked in the background. */
  'wl:sky_late': (data: WlSkyLatePayload) => void;
  'presence:online_count': (data: PresenceOnlineCountPayload) => void;
  'notification:new': (data: NotificationPayload) => void;
  'notification:unread_count': (data: NotificationUnreadCountPayload) => void;
  'session:state': (data: SessionStatePayload) => void;
  'session:blocked': (data: SessionBlockedPayload) => void;
  'system:status': (data: SystemStatusPayload) => void;
  'auth:force_logout': (data: ForceLogoutPayload) => void;
  'lobby:state': (data: LobbyState) => void;
  /** The room has a new host (handed over by the old one). The room's state follows. */
  'lobby:host_changed': (data: { lobbyId: string; fromUserId: string; toUserId: string; username: string }) => void;
  /** Sent to the player the host removed from a room. */
  'lobby:kicked': (data: { lobbyId: string }) => void;
  'lobby:auction_pack_asked': (data: { lobbyId: string; pack: string; userId: string; username: string }) => void;
  /** This user's paid Auction packs changed (bought, refunded, restored). */
  'auction:packs_changed': (data: { packs: string[] }) => void;
  'lobby:challenge_created': (data: LobbyChallengeCreatedPayload) => void;
  'lobby:challenge_received': (data: LobbyChallengeInvitePayload) => void;
  'lobby:challenge_status': (data: LobbyChallengeStatusPayload) => void;
  'draft:start': (data: DraftState) => void;
  'draft:banned': (data: { actorId: string; categoryId: string }) => void;
  'draft:complete': (data: { halfOneCategoryId: string }) => void;
  'draft:opponent_disconnected': (data: DraftOpponentDisconnectedPayload) => void;
  'draft:resume': (data: DraftResumePayload) => void;
  'match:start': (data: MatchStartPayload) => void;
  'match:waiting_for_ready': (data: MatchWaitingForReadyPayload) => void;
  'match:countdown': (data: MatchCountdownPayload) => void;
  'match:state': (data: MatchStatePayload) => void;
  'match:party_state': (data: MatchPartyStatePayload) => void;
  'match:question': (data: MatchQuestionPayload) => void;
  'match:opponent_answered': (data: MatchOpponentAnsweredPayload) => void;
  'match:answer_ack': (data: MatchAnswerAckPayload) => void;
  'match:countdown_guess_ack': (data: MatchCountdownGuessAckPayload) => void;
  'match:opponent_countdown_progress': (data: MatchOpponentCountdownProgressPayload) => void;
  'match:clues_guess_ack': (data: MatchCluesGuessAckPayload) => void;
  'match:round_result': (data: MatchRoundResultPayload) => void;
  'match:final_results': (data: MatchFinalResultsPayload) => void;
  'match:forfeit_pending': (data: MatchForfeitPendingPayload) => void;
  'match:opponent_disconnected': (data: MatchOpponentDisconnectedPayload) => void;
  'match:party_dropout': (data: MatchPartyDropoutPayload) => void;
  'match:resume': (data: MatchResumePayload) => void;
  'match:rejoin_available': (data: MatchRejoinAvailablePayload) => void;
  'ranked:search_started': (data: RankedSearchStartedPayload) => void;
  'ranked:match_found': (data: RankedMatchFoundPayload) => void;
  'ranked:queue_left': () => void;
  'auction:error': (data: AuctionErrorPayload) => void;
  'auction2:state': (data: Auction2StatePayload) => void;
  /** Sent beside `auction2:state`; a socket that synced with `patches` gets only this for a change. */
  'auction2:patch': (data: Auction2PatchPayload) => void;
  'auction2:finished': (data: Auction2FinishedPayload) => void;
  'auction2:reaction': (data: Auction2ReactionPayload) => void;
  /** A Toxic Cards emote at the table: apart from the reactions, which older pages take for ones they know. */
  'auction2:emote': (data: Auction2ReactionPayload) => void;
  'auction2:error': (data: AuctionErrorPayload) => void;
  'auction:search_start': (data: AuctionSearchStartedPayload) => void;
  'auction:search_status': (data: AuctionSearchStatusPayload) => void;
  'auction:search_cancelled': (data: AuctionSearchCancelledPayload) => void;
  'auction:match_found': (data: AuctionMatchFoundPayload) => void;
  'auction:match_started': (data: AuctionMatchStartedPayload) => void;
  'auction:state': (data: AuctionStatePayload) => void;
  'auction:round_started': (data: AuctionRoundStartedPayload) => void;
  'auction:waiting_for_ready': (data: AuctionWaitingForReadyPayload) => void;
  'auction:clue_revealed': (data: AuctionClueRevealedPayload) => void;
  'auction:bidding_started': (data: AuctionBiddingStartedPayload) => void;
  'auction:turn_started': (data: AuctionTurnStartedPayload) => void;
  'auction:bid_accepted': (data: AuctionBidAcceptedPayload) => void;
  'auction:fold_accepted': (data: AuctionFoldAcceptedPayload) => void;
  'auction:turn_timeout': (data: AuctionTurnTimeoutPayload) => void;
  'auction:opponent_disconnected': (data: AuctionOpponentDisconnectedPayload) => void;
  'auction:paused': (data: AuctionPausedPayload) => void;
  'auction:resume': (data: AuctionResumePayload) => void;
  'auction:rejoin_available': (data: AuctionRejoinAvailablePayload) => void;
  'auction:resume_countdown': (data: AuctionResumeCountdownPayload) => void;
  'auction:player_forfeited': (data: AuctionPlayerForfeitedPayload) => void;
  'auction:round_revealed': (data: AuctionRoundRevealedPayload) => void;
  'auction:squad_updated': (data: AuctionSquadUpdatedPayload) => void;
  'auction:solo_pick_started': (data: AuctionSoloPickStartedPayload) => void;
  'auction:solo_pick_selected': (data: AuctionSoloPickSelectedPayload) => void;
  'auction:match_finished': (data: AuctionMatchFinishedPayload) => void;
  'grid:error': (data: ErrorPayload) => void;
  'grid:search_state': (data: FootballGridSearchStatePayload) => void;
  'zone:search_state': (data: ZoneMatchSearchStatePayload) => void;
  'zone:queue_info': (data: ZoneMatchQueueInfoPayload) => void;
  'zone:rematch': (data: ZoneMatchRematchPayload) => void;
  'duel:found': (data: DuelFoundPayload) => void;
  /** Sent on every connect: the player's live duel, or null (a remembered duel has ended). */
  'duel:active': (data: DuelFoundPayload | null) => void;
  'duel:state': (data: DuelStatePayload) => void;
  'duel:command_result': (data: DuelCommandResultPayload) => void;
  'duel:error': (data: ErrorPayload & { matchId?: string }) => void;
  'room:found': (data: RoomFoundPayload) => void;
  /** Sent on every connect: the player's live room match, or null. */
  'room:active': (data: RoomFoundPayload | null, meta?: RoomPointerMeta) => void;
  /** Sent on every connect: the live match of the player's room that they no longer play in, or null. */
  'room:sitting_out': (data: { matchId: string; lobbyId: string; reason: 'left' | 'out' } | null, meta?: RoomPointerMeta) => void;
  /** A full snapshot (envelope + per-viewer game view); a resync rebuilds the screen from it. */
  'room:state': (data: RoomStatePayload) => void;
  /** What the rival is doing this moment, ahead of any state; nothing to act on. */
  'room:signal': (data: { matchId: string; signal: import('./services/room-signals.service.js').RoomSignalOut }) => void;
  'room:search_state': (data: RoomSearchStatePayload) => void;
  'rank:preview': (data: RankPreviewPayload) => void;
  'rank:result': (data: RankResultPayload) => void;
  'rank:stakes': (data: RankStakes) => void;
  'karma:state': (data: KarmaMatchView) => void;
  'match:emotes': (data: { source: 'room' | 'grid'; matchId: string; owned: MatchEmote[] }) => void;
  /** One player's emote, sent to everybody at the table (him included). */
  'match:emote': (data: { source: 'room' | 'grid'; matchId: string; userId: string; kind: MatchEmote; at: string }) => void;
  /** A vote moved: ask again. */
  'karma:changed': () => void;
  'rank:me': (data: { game: string; standing: unknown }) => void;
  'room:command_result': (data: { matchId: string; commandId: string; ok: boolean; code?: string }) => void;
  'room:error': (data: ErrorPayload & { matchId?: string }) => void;
  'grid:match_found': (data: FootballGridMatchFoundPayload) => void;
  'grid:loading_state': (data: FootballGridStatePayload) => void;
  'grid:countdown': (data: FootballGridStatePayload & { countdownEndsAt: string }) => void;
  'grid:state': (data: FootballGridStatePayload) => void;
  /** A typed answer is being live-checked; the next state ends it. */
  'grid:checking': (data: GridCheckingPayload) => void;
  /** No check is running for this state version (any shown one is over). */
  'grid:checking_ended': (data: { matchId: string; stateVersion: number }) => void;
  'grid:command_result': (data: FootballGridCommandResultPayload) => void;
  'grid:turn_resolved': (data: FootballGridTurnResolvedPayload) => void;
  'grid:paused': (data: FootballGridStatePayload) => void;
  'grid:resumed': (data: FootballGridStatePayload) => void;
  'grid:completed': (data: FootballGridCompletedPayload) => void;
  'grid:report_received': (data: { reportId: string; attemptId: string }) => void;
  'grid:options': (data: FootballGridOptionsPayload) => void;
  'grid:answers': (data: FootballGridAnswersPayload) => void;
  'grid:review': (data: FootballGridReviewPayload) => void;
  'grid:rematch_state': (data: FootballGridRematchStatePayload) => void;
  'warmup:state': (data: WarmupStatePayload) => void;
  'warmup:tapped': (data: WarmupTappedPayload) => void;
  'warmup:over': (data: WarmupOverPayload) => void;
  'warmup:restarted': (data: WarmupRestartedPayload) => void;
  'warmup:scores': (data: WarmupScoresPayload) => void;
}

export interface RankPreviewPayload {
  source: 'room' | 'grid';
  matchId: string;
  game: string;
  deltas?: { win: number; loss: number; draw?: number };
}
