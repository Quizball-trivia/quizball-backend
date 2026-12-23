export type FootballGridLocale = 'en' | 'ka' | 'es' | 'tr' | 'ru' | 'pt' | 'de' | 'fr' | 'el' | 'it' | 'id' | 'ar';
export type FootballGridDifficulty = 'easy' | 'normal' | 'hard';
export type FootballGridOrigin = 'random' | 'challenge' | 'private' | 'public' | 'code';

export type FootballGridSeriesFormat = 'single' | 'bo3' | 'bo5' | 'bo7';

/**
 * Board difficulty mix for a pairing: 'starter' = easy boards only (a player's first games), 'gentle' = mostly
 * easy (default), 'balanced' = leans normal.
 */
export type FootballGridDifficultyProfile = 'starter' | 'gentle' | 'balanced';

export type FootballGridAnswerMode = 'type' | 'choice';

/** The rules one series plays by. Ranked and random games use the defaults; a friend room's host may change them. */
export interface FootballGridSettings {
  turnMs: number;
  /** 'choice': the player to move may ask for four footballers to pick from instead of typing a name. */
  answerMode: FootballGridAnswerMode;
  /** Only boards of this difficulty; null = the usual mix for the players. */
  boardDifficulty: FootballGridDifficulty | null;
}

/** Best-of-N progress, attached to state and completion payloads. */
export interface FootballGridSeriesInfo {
  seriesId: string;
  format: FootballGridSeriesFormat;
  /** 1-based index of the game this state belongs to. */
  gameIndex: number;
  /** Games needed to take the series (2 for bo3, 3 for bo5, 4 for bo7). */
  targetWins: number;
  wins: Record<string, number>;
  draws: number;
  /** Set once the series is decided; null while games remain. */
  winnerUserId: string | null;
  finished: boolean;
}

export type FootballGridSeriesAdvance =
  | { kind: 'none' }
  | { kind: 'closed'; seriesId: string; winnerUserId: string | null; alreadyRecorded: boolean }
  | {
      kind: 'continued';
      seriesId: string;
      /** Set when the next game already exists (retry path); otherwise it must be created with pairingToken. */
      nextMatchId: string | null;
      pairingToken: string | null;
      players: Array<{ userId: string; seat: 1 | 2; isBot: boolean }>;
      openerSeat: 1 | 2;
      theme: string;
      origin: FootballGridOrigin;
      lobbyId: string | null;
      rematchIndex: number;
    };
export type FootballGridStatus =
  | 'handoff'
  | 'loading'
  | 'countdown'
  | 'active'
  | 'paused'
  | 'completed'
  | 'forfeited'
  | 'cancelled';

export type FootballGridPhase =
  | 'handoff'
  | 'loading'
  | 'countdown'
  | 'turn'
  | 'paused'
  | 'service_interruption'
  | 'terminal';

export type FootballGridResolutionOutcome =
  | 'correct'
  | 'wrong'
  | 'ambiguous'
  | 'already_used';

export type FootballGridCompletionReason =
  | 'line'
  | 'board_full'
  /** No line is still possible for either player: an automatic draw. */
  | 'board_dead'
  /** One player offered a draw and the other accepted. */
  | 'draw_agreed'
  | 'turn_limit'
  | 'forfeit'
  | 'no_action_timeouts'
  | 'disconnect_timeout'
  | 'loading_no_show'
  | 'simultaneous_disconnect'
  | 'administrative_cancel';

export interface FootballGridCriterionView {
  id: string;
  key: string;
  family: 'club' | 'country' | 'league' | 'manager' | 'teammate' | 'trophy_award' | 'wildcard';
  labelEn: string;
  labelKa: string;
  labelEs?: string | null;
  labelTr?: string | null;
  labelRu?: string | null;
  labelPt?: string | null;
  labelDe?: string | null;
  labelFr?: string | null;
  labelIt?: string | null;
  labelId?: string | null;
  labelAr?: string | null;
  labelEl?: string | null;
  assetKey: string | null;
  difficulty: FootballGridDifficulty;
}

export interface FootballGridBoardView {
  boardId: string;
  boardVersion: number;
  checksum: string;
  rows: [FootballGridCriterionView, FootballGridCriterionView, FootballGridCriterionView];
  columns: [FootballGridCriterionView, FootballGridCriterionView, FootballGridCriterionView];
}

export interface FootballGridPlayerState {
  userId: string;
  seat: 1 | 2;
  isBot: boolean;
  handoffAcknowledged: boolean;
  ready: boolean;
  noActionTimeouts: number;
  pauseBudgetRemainingMs: number;
  /** A declined draw offer locks the offerer out until this turn number. */
  drawOfferLockedUntilTurn: number;
  /** "Prove it": this player still has their one challenge of the series. Absent/false when the trial is off. */
  challengeAvailable?: boolean;
}

export type FootballGridChallengeQuestionKind = 'nationality' | 'position' | 'birth_decade';

export interface FootballGridChallengeQuestion {
  kind: FootballGridChallengeQuestionKind;
  /** Nationality: country names. Position: GK | DEF | MID | FWD. Birth decade: the decade's first year. */
  options: string[];
}

/**
 * "Prove it": one player doubts the other really knew the footballer they just named.
 * 'window' — the answer would win the board and `byUserId` may still challenge it; 'quiz' — `targetUserId` is
 * answering quick questions about the footballer; 'resolved' — the last challenge's outcome, kept for display.
 * The clock for 'window' and 'quiz' is the state's turn deadline. The answer key never lives here.
 */
export interface FootballGridChallenge {
  status: 'window' | 'quiz' | 'resolved';
  byUserId: string;
  targetUserId: string;
  cellIndex: number;
  playerName: string;
  /** The challenged answer completes a line: the board is decided once the challenge is. */
  pendingWin: boolean;
  questions?: FootballGridChallengeQuestion[];
  outcome?: 'passed' | 'failed' | 'timeout';
  picks?: Array<number | null> | null;
  correct?: number[];
}

export interface FootballGridDrawOffer {
  byUserId: string;
  /** The turn the offer was made on; it lapses when that turn ends. */
  turnNumber: number;
  offeredAt: string;
}

export interface FootballGridClaimState {
  /** False when the clues and player record leave fewer than two quiz questions. */
  challengeable?: boolean;
  cellIndex: number;
  footballPlayerId: string;
  displayName?: string;
  /** His name in the alphabets that are not Latin, so a client never needs the whole roster to write it. */
  nameKa?: string;
  nameRu?: string;
  nameEl?: string;
  nameAr?: string;
  imageUrl?: string | null;
  claimantUserId: string;
  turnNumber: number;
}

export interface FootballGridState {
  matchId: string;
  /** Orders a player's matches: a missed result can arrive over a later board. Unset only before the match is stored. */
  createdAt?: string;
  status: FootballGridStatus;
  phase: FootballGridPhase;
  board: FootballGridBoardView;
  players: [FootballGridPlayerState, FootballGridPlayerState];
  openerUserId: string;
  currentPlayerUserId: string | null;
  winnerUserId: string | null;
  turnNumber: number;
  stateVersion: number;
  wrongAnswerVisibility?: boolean;
  claims: FootballGridClaimState[];
  phaseDeadlineAt: string | null;
  turnDeadlineAt: string | null;
  turnRemainingMs: number | null;
  pausedAt: string | null;
  pausedFromPhase?: 'countdown' | 'turn' | null;
  reconnectDeadlineAt: string | null;
  completionReason: FootballGridCompletionReason | null;
  drawOffer: FootballGridDrawOffer | null;
  challenge?: FootballGridChallenge | null;
  settings: FootballGridSettings;
}

export interface FootballGridAliasRecord {
  id: string;
  playerId: string;
  alias: string;
  normalizedAlias: string;
  locale: 'en' | 'ka' | 'es' | 'tr' | 'ru' | 'pt' | 'de' | 'fr' | 'el' | 'it' | 'id' | 'ar' | 'translit';
  acceptancePolicy: 'exact' | 'unique_only' | 'safe_typo';
}

/** Private audit data; never include in command responses, broadcasts or analytics. */
export interface FootballGridResolutionDiagnostics {
  version: 1;
  reason: 'accepted' | 'empty_input' | 'no_matching_alias' | 'recognized_not_in_cell'
    | 'multiple_cell_candidates' | 'multiple_typo_candidates' | 'nearest_typo_not_on_board' | 'nearest_typo_not_in_cell'
    | 'player_already_used';
  method: 'none' | 'exact' | 'orthographic' | 'word_order' | 'name_form' | 'safe_typo';
  candidatePlayerIds: string[];
  candidateCount: number;
  candidatesTruncated: boolean;
  cellCandidateCount: number;
}

export interface FootballGridResolvedAnswer {
  outcome: FootballGridResolutionOutcome;
  playerId: string | null;
  aliasId: string | null;
  normalizedInput: string;
  diagnostics: FootballGridResolutionDiagnostics;
  /** Everyone the name belongs to, when they are more than the diagnostics keep. */
  namesakeIds?: string[];
}

export interface FootballGridBoardCandidate {
  boardId: string;
  releaseId: string;
  version: number;
  checksum: string;
  difficulty: FootballGridDifficulty;
  /** League pack; 'european' (default) is the full mix. */
  theme?: string;
  rows: [FootballGridCriterionView, FootballGridCriterionView, FootballGridCriterionView];
  columns: [FootballGridCriterionView, FootballGridCriterionView, FootballGridCriterionView];
  cells: Array<{
    playerIds: string[];
    recognizablePlayerIds: string[];
  }>;
}
