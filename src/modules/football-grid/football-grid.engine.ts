import type {
  FootballGridBoardView,
  FootballGridChallenge,
  FootballGridChallengeQuestion,
  FootballGridClaimState,
  FootballGridCompletionReason,
  FootballGridResolutionOutcome,
  FootballGridSettings,
  FootballGridState,
} from './football-grid.types.js';
import { DEFAULT_FOOTBALL_GRID_SETTINGS, FOOTBALL_GRID_DEFAULT_TURN_MS } from './football-grid.settings.js';

/** The standard turn; a friend room may play 20 or 60 seconds (state.settings.turnMs). */
export const FOOTBALL_GRID_TURN_MS = FOOTBALL_GRID_DEFAULT_TURN_MS;
// 5s: long enough for the pre-match showdown + board build-in animation the
// web client plays during this phase (owner request 2026-08-27).
// 5 s kickoff gate + 3 s board reveal on the client before the first turn.
export const FOOTBALL_GRID_COUNTDOWN_MS = 8_000;
/**
 * A later board of a series: both players are already at the table, so the kickoff gate is cut to the 2 s it takes to
 * say whose move it is, before the same 3 s board reveal.
 */
export const FOOTBALL_GRID_SERIES_COUNTDOWN_MS = 5_000;
export const FOOTBALL_GRID_HANDOFF_MS = 30_000;
/**
 * A series' next game is dealt the moment a game ends, but announced to the players only after this long. The client
 * keeps the finished board up by itself (its winning line, then the answers its open squares would have taken), so
 * the announcement no longer has to wait for that: the handoff and loading happen underneath.
 */
export const FOOTBALL_GRID_SERIES_NEXT_GAME_DELAY_MS = 3_500;
/**
 * An answer sends a ball at the wall, and the next player only sees where it went once it lands (2.3 s on the web
 * stage). Their turn gets that long on top, so the clock they read starts when they can act. Skips and timeouts send
 * no ball and get nothing.
 */
export const FOOTBALL_GRID_ANSWER_HANDOVER_MS = 2_500;
/** The handoff redelivery waits this much longer than the announcement, so it is only ever the fallback. */
export const FOOTBALL_GRID_SERIES_HANDOFF_REDELIVERY_GRACE_MS = 2_000;
export const FOOTBALL_GRID_READY_MS = 20_000;
export const FOOTBALL_GRID_RECONNECT_MS = 30_000;
export const FOOTBALL_GRID_INITIAL_PAUSE_BUDGET_MS = 60_000;
export const FOOTBALL_GRID_MAX_NO_ACTION_TIMEOUTS = 3;
// If a durable command cannot commit (DB blip), the match pauses for this
// long while recovery retries the command. When the deadline passes without
// a successful recovery the match is cancelled administratively instead of
// stranding both players until the stale-match sweeper eventually acts.
export const FOOTBALL_GRID_SERVICE_INTERRUPTION_MS = 120_000;
// Hard ceiling on total turns so two humans answering wrong forever cannot
// keep a match (and its timers/rows) alive indefinitely. Generous enough that
// legitimate play almost always ends by line or board_full first.
export const FOOTBALL_GRID_MAX_TURNS = 40;
/** Turns an offerer sits out after a declined draw offer (their own next two turns). */
export const FOOTBALL_GRID_DRAW_OFFER_LOCK_TURNS = 4;

/** "Prove it": how long the rival has to challenge an answer that would win the board. */
export const FOOTBALL_GRID_CHALLENGE_WINDOW_MS = 8_000;
/** "Prove it": how long the challenged player has for the whole quiz. */
export const FOOTBALL_GRID_CHALLENGE_QUIZ_MS = 12_000;
/** "Prove it": the deciding answer and the result card are shown this long; the challenger's next turn gets it back. */
export const FOOTBALL_GRID_CHALLENGE_REVEAL_MS = 4_500;

export const FOOTBALL_GRID_WIN_LINES: ReadonlyArray<readonly [number, number, number]> = [
  [0, 1, 2],
  [3, 4, 5],
  [6, 7, 8],
  [0, 3, 6],
  [1, 4, 7],
  [2, 5, 8],
  [0, 4, 8],
  [2, 4, 6],
];

export type FootballGridRuleErrorCode =
  | 'INVALID_STATE'
  | 'STALE_STATE'
  | 'NOT_PARTICIPANT'
  | 'NOT_YOUR_TURN'
  | 'CELL_OCCUPIED'
  | 'PLAYER_ALREADY_USED'
  | 'INVALID_CELL'
  | 'DRAW_OFFER_PENDING'
  | 'DRAW_OFFER_LOCKED'
  | 'NO_DRAW_OFFER'
  | 'OWN_DRAW_OFFER'
  | 'CHALLENGE_PENDING'
  | 'CHALLENGE_UNAVAILABLE'
  | 'NO_CHALLENGE'
  | 'LATE_COMMAND';

export class FootballGridRuleError extends Error {
  constructor(public readonly code: FootballGridRuleErrorCode, message: string) {
    super(message);
    this.name = 'FootballGridRuleError';
  }
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function cloneState(state: FootballGridState): FootballGridState {
  return {
    ...state,
    players: state.players.map((player) => ({ ...player })) as FootballGridState['players'],
    claims: state.claims.map((claim) => ({ ...claim })),
    drawOffer: state.drawOffer ? { ...state.drawOffer } : null,
    challenge: state.challenge ? { ...state.challenge } : null,
  };
}

/** A "Prove it" challenge is being decided: the board takes no answers, passes or draw offers until it is. */
export function isChallengeOpen(state: Pick<FootballGridState, 'challenge'>): boolean {
  return state.challenge?.status === 'window' || state.challenge?.status === 'quiz';
}

function assertNoOpenChallenge(state: FootballGridState): void {
  if (isChallengeOpen(state)) {
    throw new FootballGridRuleError('CHALLENGE_PENDING', 'A challenge is being decided');
  }
}

function turnMs(state: FootballGridState): number {
  return state.settings?.turnMs ?? FOOTBALL_GRID_TURN_MS;
}

function assertParticipant(state: FootballGridState, userId: string): void {
  if (!state.players.some((player) => player.userId === userId)) {
    throw new FootballGridRuleError('NOT_PARTICIPANT', 'User is not a match participant');
  }
}

function assertExpectedVersion(state: FootballGridState, expectedStateVersion: number): void {
  if (state.stateVersion !== expectedStateVersion) {
    throw new FootballGridRuleError('STALE_STATE', 'Match state version is stale');
  }
}

function assertTurn(state: FootballGridState, userId: string, expectedStateVersion: number): void {
  assertParticipant(state, userId);
  assertExpectedVersion(state, expectedStateVersion);
  if (state.status !== 'active' || state.phase !== 'turn') {
    throw new FootballGridRuleError('INVALID_STATE', 'Match is not accepting turn commands');
  }
  if (state.currentPlayerUserId !== userId) {
    throw new FootballGridRuleError('NOT_YOUR_TURN', 'It is not this player\'s turn');
  }
  assertNoOpenChallenge(state);
}

function otherPlayerId(state: FootballGridState, userId: string): string {
  const player = state.players.find((candidate) => candidate.userId !== userId);
  if (!player) throw new FootballGridRuleError('INVALID_STATE', 'Opponent is missing');
  return player.userId;
}

function resetActionTimeouts(state: FootballGridState, userId: string): void {
  const player = state.players.find((candidate) => candidate.userId === userId);
  if (player) player.noActionTimeouts = 0;
}

function advanceTurn(state: FootballGridState, actorUserId: string, nowMs: number, handoverMs = 0): void {
  // Evaluate the cap against the NEXT turn number without mutating state:
  // the terminal match row must keep the resolving turn's number so the
  // claim-validation trigger (which equates terminal claims with the
  // persisted turn) still accepts a correct answer at the boundary.
  if (state.turnNumber + 1 >= FOOTBALL_GRID_MAX_TURNS) {
    complete(state, null, 'turn_limit', nowMs);
    return;
  }
  state.turnNumber += 1;
  state.currentPlayerUserId = otherPlayerId(state, actorUserId);
  state.turnDeadlineAt = iso(nowMs + turnMs(state) + handoverMs);
  state.phaseDeadlineAt = state.turnDeadlineAt;
  state.turnRemainingMs = turnMs(state) + handoverMs;
  // An unanswered draw offer lapses with the turn it was made on.
  // An ignored offer lapses with the same lock as a declined one, so the
  // off-turn player cannot re-offer every turn.
  if (state.drawOffer) {
    const offerer = state.players.find((player) => player.userId === state.drawOffer!.byUserId);
    if (offerer) offerer.drawOfferLockedUntilTurn = Math.max(offerer.drawOfferLockedUntilTurn ?? 0, state.drawOffer.turnNumber + FOOTBALL_GRID_DRAW_OFFER_LOCK_TURNS);
  }
  state.drawOffer = null;
  // A decided challenge is shown during the turn it was decided on; later it would only replay an old result.
  if (state.challenge?.status === 'resolved') state.challenge = null;
  state.stateVersion += 1;
}

function complete(
  state: FootballGridState,
  winnerUserId: string | null,
  reason: FootballGridCompletionReason,
  nowMs: number,
): void {
  state.status = reason === 'forfeit' || reason === 'no_action_timeouts' || reason === 'disconnect_timeout'
    ? 'forfeited'
    : reason === 'loading_no_show' || reason === 'simultaneous_disconnect' || reason === 'administrative_cancel'
      ? 'cancelled'
      : 'completed';
  state.phase = 'terminal';
  state.winnerUserId = winnerUserId;
  state.drawOffer = null;
  if (isChallengeOpen(state)) state.challenge = null;
  state.currentPlayerUserId = null;
  state.phaseDeadlineAt = null;
  state.turnDeadlineAt = null;
  state.reconnectDeadlineAt = null;
  state.turnRemainingMs = null;
  state.pausedAt = null;
  state.pausedFromPhase = null;
  state.completionReason = reason;
  state.stateVersion += 1;
  void nowMs;
}

export function createFootballGridState(input: {
  matchId: string;
  board: FootballGridBoardView;
  players: Array<{ userId: string; seat: 1 | 2; isBot?: boolean }>;
  openerUserId: string;
  nowMs: number;
  wrongAnswerVisibility?: boolean;
  settings?: FootballGridSettings;
}): FootballGridState {
  if (input.players.length !== 2 || new Set(input.players.map((player) => player.userId)).size !== 2) {
    throw new FootballGridRuleError('INVALID_STATE', 'Football Grid requires exactly two unique players');
  }
  if (!input.players.some((player) => player.userId === input.openerUserId)) {
    throw new FootballGridRuleError('INVALID_STATE', 'Opener must be a participant');
  }

  return {
    matchId: input.matchId,
    status: 'handoff',
    phase: 'handoff',
    board: input.board,
    players: [...input.players]
      .sort((a, b) => a.seat - b.seat)
      .map((player) => ({
        userId: player.userId,
        seat: player.seat,
        isBot: player.isBot ?? false,
        handoffAcknowledged: player.isBot ?? false,
        ready: player.isBot ?? false,
        noActionTimeouts: 0,
        pauseBudgetRemainingMs: FOOTBALL_GRID_INITIAL_PAUSE_BUDGET_MS,
        drawOfferLockedUntilTurn: 0,
      })) as FootballGridState['players'],
    openerUserId: input.openerUserId,
    currentPlayerUserId: null,
    winnerUserId: null,
    turnNumber: 0,
    stateVersion: 0,
    wrongAnswerVisibility: input.wrongAnswerVisibility ?? false,
    claims: [],
    phaseDeadlineAt: iso(input.nowMs + FOOTBALL_GRID_HANDOFF_MS),
    turnDeadlineAt: null,
    turnRemainingMs: null,
    pausedAt: null,
    pausedFromPhase: null,
    reconnectDeadlineAt: null,
    completionReason: null,
    drawOffer: null,
    settings: input.settings ?? DEFAULT_FOOTBALL_GRID_SETTINGS,
  };
}

export function acknowledgeHandoff(
  inputState: FootballGridState,
  userId: string,
  expectedStateVersion: number,
  nowMs: number,
): FootballGridState {
  assertParticipant(inputState, userId);
  assertExpectedVersion(inputState, expectedStateVersion);
  if (inputState.status !== 'handoff') {
    throw new FootballGridRuleError('INVALID_STATE', 'Match is not waiting for handoff acknowledgement');
  }
  const state = cloneState(inputState);
  const player = state.players.find((candidate) => candidate.userId === userId)!;
  if (!player.handoffAcknowledged) {
    player.handoffAcknowledged = true;
    state.stateVersion += 1;
  }
  if (state.players.every((candidate) => candidate.handoffAcknowledged)) {
    state.status = 'loading';
    state.phase = 'loading';
    state.phaseDeadlineAt = iso(nowMs + FOOTBALL_GRID_READY_MS);
    state.stateVersion += 1;
  }
  return state;
}

export function markReady(
  inputState: FootballGridState,
  userId: string,
  expectedStateVersion: number,
  nowMs: number,
  /** How long the countdown runs once both are ready: shorter for a later board of a series. */
  countdownMs: number = FOOTBALL_GRID_COUNTDOWN_MS,
): FootballGridState {
  assertParticipant(inputState, userId);
  assertExpectedVersion(inputState, expectedStateVersion);
  if (inputState.status !== 'loading') {
    throw new FootballGridRuleError('INVALID_STATE', 'Match is not waiting for client readiness');
  }
  const state = cloneState(inputState);
  const player = state.players.find((candidate) => candidate.userId === userId)!;
  if (!player.ready) {
    player.ready = true;
    state.stateVersion += 1;
  }
  if (state.players.every((candidate) => candidate.ready)) {
    state.status = 'countdown';
    state.phase = 'countdown';
    state.phaseDeadlineAt = iso(nowMs + countdownMs);
    state.stateVersion += 1;
  }
  return state;
}

export function startTurnAfterCountdown(
  inputState: FootballGridState,
  expectedStateVersion: number,
  nowMs: number,
): FootballGridState {
  assertExpectedVersion(inputState, expectedStateVersion);
  if (inputState.status !== 'countdown' || inputState.phase !== 'countdown') {
    throw new FootballGridRuleError('INVALID_STATE', 'Countdown is not active');
  }
  const state = cloneState(inputState);
  state.status = 'active';
  state.phase = 'turn';
  state.currentPlayerUserId = state.openerUserId;
  state.turnDeadlineAt = iso(nowMs + turnMs(state));
  state.phaseDeadlineAt = state.turnDeadlineAt;
  state.turnRemainingMs = turnMs(state);
  state.stateVersion += 1;
  return state;
}

export function detectWinningUser(claims: FootballGridClaimState[]): string | null {
  const byCell = new Map(claims.map((claim) => [claim.cellIndex, claim.claimantUserId]));
  for (const [a, b, c] of FOOTBALL_GRID_WIN_LINES) {
    const userId = byCell.get(a);
    if (userId && byCell.get(b) === userId && byCell.get(c) === userId) return userId;
  }
  return null;
}

/** A line is still winnable for a player while none of its cells belongs to the opponent. */
export function countWinnableLines(claims: FootballGridClaimState[], userId: string): number {
  const byCell = new Map(claims.map((claim) => [claim.cellIndex, claim.claimantUserId]));
  return FOOTBALL_GRID_WIN_LINES.filter((line) =>
    line.every((cell) => {
      const owner = byCell.get(cell);
      return owner === undefined || owner === userId;
    })).length;
}

export function hasWinnableLine(claims: FootballGridClaimState[], userId: string): boolean {
  return countWinnableLines(claims, userId) > 0;
}

/**
 * Nobody can complete a line any more. Cells are locked once claimed, so a
 * board can go dead well before it is full — without this the players would
 * only be passing at each other until the turn cap.
 */
export function isBoardDead(state: Pick<FootballGridState, 'claims' | 'players'>): boolean {
  return state.players.every((player) => !hasWinnableLine(state.claims, player.userId));
}

export function applyResolvedAnswer(
  inputState: FootballGridState,
  input: {
    userId: string;
    expectedStateVersion: number;
    cellIndex: number;
    outcome: FootballGridResolutionOutcome;
    footballPlayerId: string | null;
    nowMs: number;
    /** "Prove it": false when no quiz can be built about this footballer, so there is nothing to offer. */
    challengeable?: boolean;
  },
): FootballGridState {
  assertTurn(inputState, input.userId, input.expectedStateVersion);
  if (!Number.isInteger(input.cellIndex) || input.cellIndex < 0 || input.cellIndex > 8) {
    throw new FootballGridRuleError('INVALID_CELL', 'Cell index must be between 0 and 8');
  }
  if (inputState.claims.some((claim) => claim.cellIndex === input.cellIndex)) {
    throw new FootballGridRuleError('CELL_OCCUPIED', 'Cell is already occupied');
  }
  if (
    input.outcome === 'correct'
    && input.footballPlayerId
    && inputState.claims.some((claim) => claim.footballPlayerId === input.footballPlayerId)
  ) {
    throw new FootballGridRuleError('PLAYER_ALREADY_USED', 'Footballer is already used');
  }
  if (input.outcome === 'ambiguous') return cloneState(inputState);

  const state = cloneState(inputState);
  resetActionTimeouts(state, input.userId);
  if (input.outcome === 'correct') {
    if (!input.footballPlayerId) {
      throw new FootballGridRuleError('INVALID_STATE', 'Correct resolution requires a footballer');
    }
    state.claims.push({
      cellIndex: input.cellIndex,
      footballPlayerId: input.footballPlayerId,
      ...(input.challengeable === false ? { challengeable: false } : {}),
      claimantUserId: input.userId,
      turnNumber: state.turnNumber,
    });
    const winner = detectWinningUser(state.claims);
    if (winner) {
      // "Prove it": a human rival who still holds their challenge gets a short window to use it on the winning
      // answer before the board is decided. The turn number moves on as after any answer, so the claim is stored
      // exactly like one that did not win.
      const rival = state.players.find((player) => player.userId !== input.userId);
      if (winner === input.userId && rival?.challengeAvailable && !rival.isBot && input.challengeable !== false && state.turnNumber + 1 < FOOTBALL_GRID_MAX_TURNS) {
        advanceTurn(state, input.userId, input.nowMs);
        // The window's own clock replaces the turn's, so no handover time is added here.
        state.turnDeadlineAt = iso(input.nowMs + FOOTBALL_GRID_CHALLENGE_WINDOW_MS);
        state.phaseDeadlineAt = state.turnDeadlineAt;
        state.turnRemainingMs = FOOTBALL_GRID_CHALLENGE_WINDOW_MS;
        state.challenge = {
          status: 'window', byUserId: rival.userId, targetUserId: input.userId,
          cellIndex: input.cellIndex, playerName: '', pendingWin: true,
        };
        return state;
      }
      complete(state, winner, 'line', input.nowMs);
      return state;
    }
    if (state.claims.length === 9) {
      complete(state, null, 'board_full', input.nowMs);
      return state;
    }
    if (isBoardDead(state)) {
      complete(state, null, 'board_dead', input.nowMs);
      return state;
    }
  }
  advanceTurn(state, input.userId, input.nowMs, FOOTBALL_GRID_ANSWER_HANDOVER_MS);
  return state;
}

function assertDrawDeadline(state: FootballGridState, nowMs: number): void {
  const deadlineMs = Date.parse(state.turnDeadlineAt ?? '');
  if (!Number.isFinite(deadlineMs) || nowMs > deadlineMs) {
    throw new FootballGridRuleError('LATE_COMMAND', 'Turn deadline has passed');
  }
}

export function offerDraw(
  inputState: FootballGridState,
  userId: string,
  expectedStateVersion: number,
  nowMs: number,
): FootballGridState {
  assertParticipant(inputState, userId);
  assertExpectedVersion(inputState, expectedStateVersion);
  if (inputState.status !== 'active' || inputState.phase !== 'turn') {
    throw new FootballGridRuleError('INVALID_STATE', 'Draw offers are only possible during a live turn');
  }
  assertNoOpenChallenge(inputState);
  assertDrawDeadline(inputState, nowMs);
  if (inputState.drawOffer) {
    throw new FootballGridRuleError('DRAW_OFFER_PENDING', 'A draw offer is already waiting for an answer');
  }
  const offerer = inputState.players.find((player) => player.userId === userId)!;
  if (offerer.drawOfferLockedUntilTurn > inputState.turnNumber) {
    throw new FootballGridRuleError('DRAW_OFFER_LOCKED', 'Draw offer declined recently; try again in a few turns');
  }
  const state = cloneState(inputState);
  state.drawOffer = { byUserId: userId, turnNumber: state.turnNumber, offeredAt: iso(nowMs) };
  state.stateVersion += 1;
  return state;
}

export function respondToDrawOffer(
  inputState: FootballGridState,
  userId: string,
  accept: boolean,
  expectedStateVersion: number,
  nowMs: number,
): FootballGridState {
  assertParticipant(inputState, userId);
  assertExpectedVersion(inputState, expectedStateVersion);
  if (!inputState.drawOffer || inputState.phase !== 'turn') {
    throw new FootballGridRuleError('NO_DRAW_OFFER', 'There is no draw offer to answer');
  }
  if (inputState.drawOffer.byUserId === userId) {
    throw new FootballGridRuleError('OWN_DRAW_OFFER', 'You cannot answer your own draw offer');
  }
  assertNoOpenChallenge(inputState);
  assertDrawDeadline(inputState, nowMs);
  const state = cloneState(inputState);
  if (accept) {
    complete(state, null, 'draw_agreed', nowMs);
    return state;
  }
  const offerer = state.players.find((player) => player.userId === state.drawOffer!.byUserId)!;
  offerer.drawOfferLockedUntilTurn = state.turnNumber + FOOTBALL_GRID_DRAW_OFFER_LOCK_TURNS;
  state.drawOffer = null;
  state.stateVersion += 1;
  return state;
}

export function passTurn(
  inputState: FootballGridState,
  userId: string,
  expectedStateVersion: number,
  nowMs: number,
): FootballGridState {
  assertTurn(inputState, userId, expectedStateVersion);
  const state = cloneState(inputState);
  resetActionTimeouts(state, userId);
  advanceTurn(state, userId, nowMs);
  return state;
}

export function expireTurn(
  inputState: FootballGridState,
  expectedStateVersion: number,
  nowMs: number,
  options?: { hadActivity?: boolean; challengeCorrect?: number[] },
): FootballGridState {
  assertExpectedVersion(inputState, expectedStateVersion);
  if (inputState.status !== 'active' || inputState.phase !== 'turn' || !inputState.currentPlayerUserId) {
    throw new FootballGridRuleError('INVALID_STATE', 'Turn cannot expire in the current state');
  }
  // A challenge owns the clock while it is open: an unused window lets the win stand, an unanswered quiz fails.
  if (inputState.challenge?.status === 'window') return waiveChallenge(inputState, null, expectedStateVersion, nowMs);
  if (inputState.challenge?.status === 'quiz') {
    const asked = inputState.challenge.questions?.length ?? 0;
    const sofar = inputState.challenge.picks ?? [];
    return resolveChallenge(inputState, {
      userId: null, expectedStateVersion, outcome: 'timeout',
      picks: sofar.length > 0 ? Array.from({ length: asked }, (_, index) => sofar[index] ?? null) : null,
      correct: options?.challengeCorrect ?? [], nowMs,
    });
  }
  const state = cloneState(inputState);
  const actor = state.players.find((player) => player.userId === state.currentPlayerUserId)!;
  actor.noActionTimeouts = options?.hadActivity ? 0 : actor.noActionTimeouts + 1;
  if (actor.noActionTimeouts >= FOOTBALL_GRID_MAX_NO_ACTION_TIMEOUTS) {
    complete(state, otherPlayerId(state, actor.userId), 'no_action_timeouts', nowMs);
    return state;
  }
  advanceTurn(state, actor.userId, nowMs);
  return state;
}

/** The rival's answer `userId` may challenge right now, or null: the open window's, or the one made on the turn just before theirs. */
export function challengeableClaim(state: FootballGridState, userId: string): FootballGridClaimState | null {
  if (state.status !== 'active' || state.phase !== 'turn') return null;
  const challenger = state.players.find((player) => player.userId === userId);
  if (!challenger?.challengeAvailable) return null;
  if (state.challenge?.status === 'quiz') return null;
  if (state.challenge?.status === 'window') {
    if (state.challenge.byUserId !== userId) return null;
    return state.claims.find((claim) => claim.cellIndex === state.challenge!.cellIndex) ?? null;
  }
  if (state.currentPlayerUserId !== userId) return null;
  return state.claims.find((claim) => claim.challengeable !== false && claim.claimantUserId !== userId && claim.turnNumber === state.turnNumber - 1) ?? null;
}

function restartTurnClock(state: FootballGridState, nowMs: number, extraMs = 0): void {
  state.turnDeadlineAt = iso(nowMs + turnMs(state) + extraMs);
  state.phaseDeadlineAt = state.turnDeadlineAt;
  state.turnRemainingMs = turnMs(state) + extraMs;
}

/**
 * "Prove it": `userId` doubts the rival's last answer. The rival gets the quiz; the challenger's one challenge of the
 * series is spent whatever the outcome. The challenger stays the player to move and the clock becomes the quiz's.
 */
export function callChallenge(
  inputState: FootballGridState,
  input: { userId: string; expectedStateVersion: number; questions: FootballGridChallengeQuestion[]; playerName: string; nowMs: number },
): FootballGridState {
  assertParticipant(inputState, input.userId);
  assertExpectedVersion(inputState, input.expectedStateVersion);
  const claim = challengeableClaim(inputState, input.userId);
  if (!claim) throw new FootballGridRuleError('CHALLENGE_UNAVAILABLE', 'There is no answer to challenge right now');
  if (input.questions.length === 0) throw new FootballGridRuleError('CHALLENGE_UNAVAILABLE', 'This answer cannot be challenged');
  assertDrawDeadline(inputState, input.nowMs);
  const state = cloneState(inputState);
  state.players.find((player) => player.userId === input.userId)!.challengeAvailable = false;
  state.currentPlayerUserId = input.userId;
  state.challenge = {
    status: 'quiz', byUserId: input.userId, targetUserId: claim.claimantUserId, cellIndex: claim.cellIndex,
    playerName: input.playerName, pendingWin: inputState.challenge?.status === 'window' && inputState.challenge.pendingWin,
    questions: input.questions.map((question) => ({ kind: question.kind, options: [...question.options] })),
  };
  state.turnDeadlineAt = iso(input.nowMs + FOOTBALL_GRID_CHALLENGE_QUIZ_MS);
  state.phaseDeadlineAt = state.turnDeadlineAt;
  state.turnRemainingMs = FOOTBALL_GRID_CHALLENGE_QUIZ_MS;
  state.stateVersion += 1;
  return state;
}

/** Whether every quiz question was answered with the right option. */
export function challengePicksPass(picks: ReadonlyArray<number | null> | null, correct: ReadonlyArray<number>): boolean {
  return Boolean(picks) && correct.length > 0 && picks!.length === correct.length && correct.every((answer, index) => picks![index] === answer);
}

/**
 * Ends the quiz. Passed: the answer stands (and wins the board if it completed a line). Failed or out of time: the
 * square is cleared and the footballer is free again. Either way the challenger plays on with a fresh clock.
 * `userId` is the challenged player answering, or null when the clock (or a bot's stand-in) decides.
 */
export function resolveChallenge(
  inputState: FootballGridState,
  input: {
    userId: string | null;
    expectedStateVersion: number;
    outcome: 'passed' | 'failed' | 'timeout';
    picks: Array<number | null> | null;
    correct: number[];
    nowMs: number;
  },
): FootballGridState {
  assertExpectedVersion(inputState, input.expectedStateVersion);
  const open = inputState.challenge;
  if (inputState.status !== 'active' || inputState.phase !== 'turn' || open?.status !== 'quiz') {
    throw new FootballGridRuleError('NO_CHALLENGE', 'There is no challenge to answer');
  }
  if (input.userId !== null) {
    assertParticipant(inputState, input.userId);
    if (open.targetUserId !== input.userId) throw new FootballGridRuleError('NO_CHALLENGE', 'This challenge is not yours to answer');
    // A player's own answers count only inside the quiz clock, even when its timer fires late.
    assertDrawDeadline(inputState, input.nowMs);
  }
  const state = cloneState(inputState);
  const resolved: FootballGridChallenge = {
    ...open, status: 'resolved', outcome: input.outcome,
    picks: input.picks ? [...input.picks] : null, correct: [...input.correct],
  };
  state.challenge = resolved;
  if (input.outcome === 'passed') {
    if (open.pendingWin) {
      complete(state, open.targetUserId, 'line', input.nowMs);
      return state;
    }
  } else {
    state.claims = state.claims.filter((claim) => claim.cellIndex !== open.cellIndex);
  }
  state.currentPlayerUserId = open.byUserId;
  restartTurnClock(state, input.nowMs, FOOTBALL_GRID_CHALLENGE_REVEAL_MS);
  state.stateVersion += 1;
  return state;
}

/**
 * "Prove it", one answer at a time: the challenged player answers the next question. A right answer shows at once and
 * the quiz goes on with the same clock; a wrong one, or the last right one, decides the challenge there and then.
 * Only the answered questions' right options join the state, so nothing ahead is given away.
 */
export function pickChallengeAnswer(
  inputState: FootballGridState,
  input: { userId: string; expectedStateVersion: number; question: number; pick: number; correct: number[]; nowMs: number },
): FootballGridState {
  assertExpectedVersion(inputState, input.expectedStateVersion);
  const open = inputState.challenge;
  if (inputState.status !== 'active' || inputState.phase !== 'turn' || open?.status !== 'quiz') {
    throw new FootballGridRuleError('NO_CHALLENGE', 'There is no challenge to answer');
  }
  assertParticipant(inputState, input.userId);
  if (open.targetUserId !== input.userId) throw new FootballGridRuleError('NO_CHALLENGE', 'This challenge is not yours to answer');
  assertDrawDeadline(inputState, input.nowMs);
  const questions = open.questions ?? [];
  const answered = open.picks ?? [];
  if (input.question !== answered.length || input.question >= questions.length) {
    throw new FootballGridRuleError('NO_CHALLENGE', 'That is not the question being asked');
  }
  if (!Number.isInteger(input.pick) || input.pick < 0 || input.pick >= questions[input.question].options.length) {
    throw new FootballGridRuleError('NO_CHALLENGE', 'There is no such answer');
  }
  const picks = [...answered, input.pick];
  const right = input.pick === input.correct[input.question];
  if (!right || picks.length === questions.length) {
    return resolveChallenge(inputState, {
      userId: input.userId, expectedStateVersion: input.expectedStateVersion, outcome: right ? 'passed' : 'failed',
      picks: questions.map((_, index) => picks[index] ?? null), correct: input.correct, nowMs: input.nowMs,
    });
  }
  const state = cloneState(inputState);
  state.challenge = { ...open, picks, correct: input.correct.slice(0, picks.length) };
  state.stateVersion += 1;
  return state;
}

/** The rival lets a board-winning answer stand (`userId`), or their window ran out (null): the board is decided. */
export function waiveChallenge(
  inputState: FootballGridState,
  userId: string | null,
  expectedStateVersion: number,
  nowMs: number,
): FootballGridState {
  assertExpectedVersion(inputState, expectedStateVersion);
  const open = inputState.challenge;
  if (inputState.status !== 'active' || inputState.phase !== 'turn' || open?.status !== 'window') {
    throw new FootballGridRuleError('NO_CHALLENGE', 'There is no challenge window to close');
  }
  if (userId !== null) {
    assertParticipant(inputState, userId);
    if (open.byUserId !== userId) throw new FootballGridRuleError('NO_CHALLENGE', 'This window is not yours to close');
  }
  const state = cloneState(inputState);
  state.challenge = null;
  complete(state, open.targetUserId, 'line', nowMs);
  return state;
}

export function pauseForDisconnect(
  inputState: FootballGridState,
  nowMs: number,
  reconnectDeadlineAtMs: number,
): FootballGridState {
  if (inputState.status !== 'active' && inputState.status !== 'countdown') {
    throw new FootballGridRuleError('INVALID_STATE', 'Match cannot pause in the current state');
  }
  const state = cloneState(inputState);
  const turnDeadlineMs = Date.parse(state.phaseDeadlineAt ?? state.turnDeadlineAt ?? '');
  state.turnRemainingMs = Number.isFinite(turnDeadlineMs)
    ? Math.max(0, turnDeadlineMs - nowMs)
    : state.turnRemainingMs;
  state.status = 'paused';
  state.phase = 'paused';
  // An offer made before the interruption should not silently resolve a turn
  // the reconnecting player sees as fresh.
  state.drawOffer = null;
  state.pausedFromPhase = inputState.phase === 'countdown' ? 'countdown' : 'turn';
  state.pausedAt = iso(nowMs);
  state.reconnectDeadlineAt = iso(reconnectDeadlineAtMs);
  state.phaseDeadlineAt = state.reconnectDeadlineAt;
  state.turnDeadlineAt = null;
  state.stateVersion += 1;
  return state;
}

export function shortenDisconnectPause(
  inputState: FootballGridState,
  reconnectDeadlineAtMs: number,
): FootballGridState {
  if (inputState.status !== 'paused' || inputState.phase !== 'paused') {
    throw new FootballGridRuleError('INVALID_STATE', 'Match is not paused for disconnect');
  }
  const state = cloneState(inputState);
  const currentDeadlineMs = Date.parse(state.reconnectDeadlineAt ?? '');
  const nextDeadlineMs = Number.isFinite(currentDeadlineMs)
    ? Math.min(currentDeadlineMs, reconnectDeadlineAtMs)
    : reconnectDeadlineAtMs;
  if (nextDeadlineMs !== currentDeadlineMs) {
    state.reconnectDeadlineAt = iso(nextDeadlineMs);
    state.phaseDeadlineAt = state.reconnectDeadlineAt;
    state.stateVersion += 1;
  }
  return state;
}

/** The pause now waits for one player only: its deadline becomes that player's own, later or sooner than before. */
export function retimeDisconnectPause(
  inputState: FootballGridState,
  reconnectDeadlineAtMs: number,
): FootballGridState {
  if (inputState.status !== 'paused' || inputState.phase !== 'paused') {
    throw new FootballGridRuleError('INVALID_STATE', 'Match is not paused for disconnect');
  }
  const state = cloneState(inputState);
  if (Date.parse(state.reconnectDeadlineAt ?? '') === reconnectDeadlineAtMs) return state;
  state.reconnectDeadlineAt = iso(reconnectDeadlineAtMs);
  state.phaseDeadlineAt = state.reconnectDeadlineAt;
  state.stateVersion += 1;
  return state;
}

export function resumeAfterReconnect(inputState: FootballGridState, nowMs: number): FootballGridState {
  if (inputState.status !== 'paused') {
    throw new FootballGridRuleError('INVALID_STATE', 'Match is not paused');
  }
  const state = cloneState(inputState);
  const remainingMs = Math.max(1, state.turnRemainingMs ?? turnMs(state));
  if (state.pausedFromPhase === 'countdown') {
    state.status = 'countdown';
    state.phase = 'countdown';
    state.turnDeadlineAt = null;
    state.phaseDeadlineAt = iso(nowMs + remainingMs);
  } else {
    state.status = 'active';
    state.phase = 'turn';
    state.turnDeadlineAt = iso(nowMs + remainingMs);
    state.phaseDeadlineAt = state.turnDeadlineAt;
  }
  state.reconnectDeadlineAt = null;
  state.pausedAt = null;
  state.pausedFromPhase = null;
  state.stateVersion += 1;
  return state;
}

export function forfeitMatch(
  inputState: FootballGridState,
  forfeitingUserId: string,
  reason: 'forfeit' | 'disconnect_timeout',
  nowMs: number,
): FootballGridState {
  assertParticipant(inputState, forfeitingUserId);
  if (inputState.phase === 'terminal') return cloneState(inputState);
  const state = cloneState(inputState);
  complete(state, otherPlayerId(state, forfeitingUserId), reason, nowMs);
  return state;
}

export function cancelNoContest(
  inputState: FootballGridState,
  reason: 'loading_no_show' | 'simultaneous_disconnect' | 'administrative_cancel',
  nowMs: number,
): FootballGridState {
  if (inputState.phase === 'terminal') return cloneState(inputState);
  const state = cloneState(inputState);
  complete(state, null, reason, nowMs);
  return state;
}

export function sanitizeFootballGridState(state: FootballGridState): FootballGridState {
  return cloneState(state);
}
