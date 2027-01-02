import type { GridRankPlayer } from './football-grid.rank.js';
import { createHash, randomUUID } from 'node:crypto';
import {
  AppError,
  AuthorizationError,
  BadRequestError,
  ConflictError,
  InternalError,
  NotFoundError,
} from '../../core/errors.js';
import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import type { GapObservation } from '../content-gaps/content-gaps.buffer.js';
import { contentGaps } from '../content-gaps/content-gaps.recorder.js';
import { appMetrics } from '../../core/metrics.js';
import type { TransactionSql } from '../../db/index.js';
import {
  acknowledgeHandoff,
  applyResolvedAnswer,
  callChallenge,
  challengeableClaim,
  challengePicksPass,
  pickChallengeAnswer,
  resolveChallenge,
  waiveChallenge,
  cancelNoContest,
  expireTurn,
  forfeitMatch,
  offerDraw,
  respondToDrawOffer,
  markReady,
  passTurn,
  pauseForDisconnect,
  resumeAfterReconnect,
  retimeDisconnectPause,
  shortenDisconnectPause,
  startTurnAfterCountdown,
  FOOTBALL_GRID_COUNTDOWN_MS,
  FOOTBALL_GRID_RECONNECT_MS,
  FOOTBALL_GRID_SERIES_COUNTDOWN_MS,
  FootballGridRuleError,
} from './football-grid.engine.js';
import { footballGridLocalNames, footballGridRosterName, type FootballGridLocalNames } from './football-grid-roster-names.js';
import {
  footballGridNameUniverse,
  type FootballGridNameUniverse,
  type FootballGridPlayerNameRecord,
} from './football-grid.answer-resolver.js';
import { footballGridNamesakes } from './football-grid-namesakes.js';
import { buildChallengeQuiz, cellCriteria } from './football-grid-challenge.js';
import { footballGridGap } from './football-grid-gaps.js';
import {
  buildFootballGridOptions,
  footballGridMatchOptionSeed,
  getFootballGridBoardPlayers,
  shownOnes,
  type FootballGridOption,
} from './football-grid-options.js';
import { footballGridRepo, type FootballGridCommandInboxRow } from './football-grid.repo.js';
import { footballGridEligibilityRepo } from './football-grid-eligibility.repo.js';
import {
  footballGridJudge,
  footballGridJudgeAnswer as judgeAnswer,
  footballGridJudgeCohort,
  FootballGridJudgeUnavailableError,
  type FootballGridJudgedBoard,
} from './football-grid-judge.service.js';
import type { FootballGridBoardPlayers } from './football-grid-options.js';
import {
  liveAcceptedPlayers, liveCheckCandidate, liveCheckContext, liveCheckedPlayer, liveCheckEnded, liveCheckOn, liveCheckReading, nameJudged,
  runFootballGridLiveCheck, storedLiveCheck,
} from './football-grid-live-check.js';
import { findNamedFootballer, nameUnsettled, type NameFinding } from './football-grid-name-check.js';
import { challengeQuizPossible } from './football-grid-challenge-eligibility.js';
import type {
  FootballGridAliasRecord,
  FootballGridOrigin,
  FootballGridResolvedAnswer,
  FootballGridState,
  FootballGridSeriesFormat,
  FootballGridSettings,
} from './football-grid.types.js';

export interface FootballGridCommandResult {
  outcome: 'correct' | 'wrong' | 'ambiguous' | 'already_used' | 'pass';
  state: FootballGridState;
  resolvedPlayerId: string | null;
  attemptId: string | null;
  duplicate: boolean;
  /** A wrong answer, for the player who gave it: no footballer of that name is known, or one is and he does not fit. */
  wrongReason?: 'unknown_name' | 'no_fit';
  /** A wrong answer, for the rival: the footballer it named, when the game knows him. Never the typed text. */
  attempted?: { name: string } & FootballGridLocalNames;
}

/** Whom a refused answer named, from the game's own records. */
function attemptedFootballer(
  content: Pick<FootballGridBoardAnswerContent, 'playerNamesById' | 'renown'>,
  resolution: FootballGridResolvedAnswer,
  identified: { playerId: string; name: string } | null,
  suggestedPlayerId: string | null = null,
): FootballGridCommandResult['attempted'] {
  if (identified) return { name: identified.name, ...footballGridLocalNames(identified.playerId) };
  if (resolution.diagnostics.reason !== 'recognized_not_in_cell') return undefined;
  const candidates = [...new Set([...resolution.diagnostics.candidatePlayerIds, ...(resolution.namesakeIds ?? [])])];
  // Several footballers carry the name: the one he tapped, else the one clearly best known; otherwise nobody is named,
  // rather than somebody he never meant.
  const known = (id: string) => content.renown?.get(id) ?? 0;
  const [first, second] = [...candidates].sort((a, b) => known(b) - known(a));
  const meant = suggestedPlayerId && candidates.includes(suggestedPlayerId) ? suggestedPlayerId
    : candidates.length === 1 || (first && known(first) > known(second)) ? first : null;
  for (const playerId of meant ? [meant] : []) {
    const onBoard = content.playerNamesById.get(playerId);
    if (onBoard) return { name: onBoard.nameEn, ...footballGridLocalNames(playerId, onBoard) };
    const onRoster = footballGridRosterName(playerId);
    if (onRoster) return onRoster;
  }
  return undefined;
}

type FootballGridBoardAnswerContent = {
  boardId: string;
  aliasReleaseId: string;
  settings: FootballGridSettings;
  aliases: FootballGridAliasRecord[];
  validPlayerIdsByCell: Map<number, string[]>;
  boardPlayerIds: string[];
  playerNamesById: Map<string, { nameEn: string; nameKa: string | null; nameRu: string | null; nameEl: string | null; nameAr?: string | null }>;
  boardPlayerNames: FootballGridPlayerNameRecord[];
  universe: FootballGridNameUniverse;
  /** Set when the match pinned a shared judge version: the cells come from it, not the board's answer list. */
  judgeVersionId: string | null;
  /** Versioned matches only: the options and the bot read the version's cells. */
  boardPlayers: FootballGridBoardPlayers | null;
  checksum: string;
  /** Versioned matches: folded duplicate records (stub id -> canonical record). */
  canonicalOf?: ReadonlyMap<string, string>;
  renown?: ReadonlyMap<string, number>;
};
const BOARD_ANSWER_CACHE_TTL_MS = 10 * 60_000;
const BOARD_ANSWER_CACHE_MAX_ENTRIES = 512;
const ALIAS_RELEASE_CACHE_TTL_MS = 30 * 60_000;
const ALIAS_RELEASE_CACHE_MAX_ENTRIES = 4;
type MatchJudgePin = NonNullable<Awaited<ReturnType<typeof footballGridRepo.getMatchJudgePin>>>;
/**
 * What a match is judged by. A match with a judge version is remembered by its pin only: the judge alone keeps that
 * version in memory, sees every use of it and lets go of it (matches used to hold on to hundreds of MB each).
 */
type BoardAnswerCacheEntry = {
  generation: number;
  value: { pin: MatchJudgePin; content: null } | { pin: null; content: FootballGridBoardAnswerContent } | null;
  expiresAt: number;
};
const boardAnswerCache = new Map<string, BoardAnswerCacheEntry>();
type AliasReleaseCacheEntry = {
  expiresAt: number;
  value: Promise<Map<string, FootballGridAliasRecord[]>>;
};
const aliasReleaseCache = new Map<string, AliasReleaseCacheEntry>();

/**
 * An old match's content points at its release's whole answer list, and most matches are never read again: what has
 * expired lets go of it. The generation stays, or a load in progress could store what an invalidation ruled out.
 */
export function releaseExpiredContent<T>(cache: Map<string, { generation: number; value: T | null; expiresAt: number }>, now: number): void {
  for (const [key, entry] of cache) {
    // A new entry, not a change to the old one: a reader may hold that across an await.
    if (entry.value !== null && entry.expiresAt <= now) cache.set(key, { ...entry, value: null });
  }
}

function trimBoardAnswerCache(): void {
  releaseExpiredContent(boardAnswerCache, Date.now());
  while (boardAnswerCache.size > BOARD_ANSWER_CACHE_MAX_ENTRIES) {
    const oldestKey = boardAnswerCache.keys().next().value as string | undefined;
    if (!oldestKey) break;
    boardAnswerCache.delete(oldestKey);
  }
}

function invalidateBoardAnswerContent(matchId: string): void {
  const current = boardAnswerCache.get(matchId);
  boardAnswerCache.delete(matchId);
  boardAnswerCache.set(matchId, {
    generation: (current?.generation ?? 0) + 1,
    value: null,
    expiresAt: Date.now() + BOARD_ANSWER_CACHE_TTL_MS,
  });
  trimBoardAnswerCache();
}

function trimAliasReleaseCache(): void {
  while (aliasReleaseCache.size > ALIAS_RELEASE_CACHE_MAX_ENTRIES) {
    const oldestKey = aliasReleaseCache.keys().next().value as string | undefined;
    if (!oldestKey) break;
    aliasReleaseCache.delete(oldestKey);
  }
}


/** Admin renames add aliases in place; drop the cached release so they match immediately. */
export function resetFootballGridAliasCache(releaseId?: string): void {
  if (releaseId) aliasReleaseCache.delete(releaseId);
  else aliasReleaseCache.clear();
}

export async function getAliasesByPlayerForRelease(
  releaseId: string,
): Promise<Map<string, FootballGridAliasRecord[]>> {
  const now = Date.now();
  const cached = aliasReleaseCache.get(releaseId);
  if (cached && cached.expiresAt > now) {
    aliasReleaseCache.delete(releaseId);
    aliasReleaseCache.set(releaseId, cached);
    return cached.value;
  }
  if (cached) aliasReleaseCache.delete(releaseId);
  const value = footballGridRepo.getAliasesForRelease(releaseId).then((aliases) => {
    const byPlayer = new Map<string, FootballGridAliasRecord[]>();
    for (const alias of aliases) {
      const current = byPlayer.get(alias.playerId) ?? [];
      current.push(alias);
      byPlayer.set(alias.playerId, current);
    }
    return byPlayer;
  });
  const entry = { value, expiresAt: now + ALIAS_RELEASE_CACHE_TTL_MS };
  aliasReleaseCache.set(releaseId, entry);
  trimAliasReleaseCache();
  try {
    return await value;
  } catch (error) {
    if (aliasReleaseCache.get(releaseId) === entry) aliasReleaseCache.delete(releaseId);
    throw error;
  }
}

/** By its version (its status is read on every use: a revocation stops the match at once), or by its own release's list. */
async function contentOf(value: NonNullable<BoardAnswerCacheEntry['value']>): Promise<FootballGridBoardAnswerContent> {
  if (value.content) return value.content;
  const { boardId, judgeVersionId, settings } = value.pin;
  return versionedAnswerContent(await footballGridJudge.getJudgedBoard(boardId, judgeVersionId!), settings);
}

async function getBoardAnswerContent(matchId: string): Promise<FootballGridBoardAnswerContent> {
  const now = Date.now();
  const cached = boardAnswerCache.get(matchId);
  if (cached?.value && cached.expiresAt > now) {
    boardAnswerCache.delete(matchId);
    boardAnswerCache.set(matchId, cached);
    return contentOf(cached.value);
  }
  const generation = cached?.generation ?? 0;
  if (cached && cached.expiresAt <= now) boardAnswerCache.delete(matchId);
  const pin = await footballGridRepo.getMatchJudgePin(matchId);
  const value = pin?.judgeVersionId ? { pin, content: null } : { pin: null, content: await legacyAnswerContent(matchId) };
  const content = await contentOf(value);
  const phase = await footballGridRepo.getMatchPhase(matchId);
  const latestGeneration = boardAnswerCache.get(matchId)?.generation ?? 0;
  if (phase === 'terminal' || phase === null || latestGeneration !== generation) return content;
  boardAnswerCache.delete(matchId);
  boardAnswerCache.set(matchId, {
    generation,
    value,
    expiresAt: Date.now() + BOARD_ANSWER_CACHE_TTL_MS,
  });
  trimBoardAnswerCache();
  return content;
}

function versionedAnswerContent(board: FootballGridJudgedBoard, settings: FootballGridSettings): FootballGridBoardAnswerContent {
  return {
    boardId: board.boardId,
    aliasReleaseId: '',
    settings,
    aliases: board.aliases,
    validPlayerIdsByCell: board.validPlayerIdsByCell,
    boardPlayerIds: board.boardPlayerIds,
    playerNamesById: board.playerNamesById,
    boardPlayerNames: board.boardPlayerNames,
    universe: board.universe,
    judgeVersionId: board.judgeVersionId,
    boardPlayers: board.boardPlayers,
    checksum: board.checksum,
    canonicalOf: board.canonicalOf,
    renown: board.renown,
  };
}

async function legacyAnswerContent(matchId: string): Promise<FootballGridBoardAnswerContent> {
  const context = await footballGridRepo.getBoardAnswerContext(matchId);
  const aliasesByPlayer = await getAliasesByPlayerForRelease(context.aliasReleaseId);
  const validPlayerIdsByCell = new Map<number, string[]>();
  const boardPlayerIds = [...new Set(context.answers.map((answer) => answer.footballPlayerId))];
  for (const answer of context.answers) {
    const current = validPlayerIdsByCell.get(answer.cellIndex) ?? [];
    current.push(answer.footballPlayerId);
    validPlayerIdsByCell.set(answer.cellIndex, current);
  }
  const playerNamesById = new Map<string, { nameEn: string; nameKa: string | null; nameRu: string | null; nameEl: string | null; nameAr?: string | null }>();
  for (const answer of context.answers) {
    playerNamesById.set(answer.footballPlayerId, { nameEn: answer.playerNameEn, nameKa: answer.playerNameKa, nameRu: answer.playerNameRu, nameEl: answer.playerNameEl, nameAr: answer.playerNameAr });
  }
  return {
    boardId: context.boardId,
    aliasReleaseId: context.aliasReleaseId,
    settings: context.settings,
    aliases: boardPlayerIds.flatMap((playerId) => aliasesByPlayer.get(playerId) ?? []),
    validPlayerIdsByCell,
    boardPlayerIds,
    playerNamesById,
    boardPlayerNames: [...playerNamesById].map(([playerId, names]) => ({ playerId, ...names })),
    universe: footballGridNameUniverse([aliasesByPlayer], footballGridNamesakes),
    judgeVersionId: null,
    boardPlayers: null,
    checksum: `${context.boardId}|${context.aliasReleaseId}`,
  };
}

type ShadowPlan = {
  usedBefore: string[];
  input?: {
    content: FootballGridBoardAnswerContent;
    cellIndex: number;
    text: string;
    pickedPlayerId: string | null;
    suggestedPlayerId?: string | null;
    legacy: FootballGridResolvedAnswer;
  };
};

/** A sampled legacy answer: the footballers used before it, read before the verdict commits (its pre-attempt state). */
async function planShadow(commandInboxId: string, usedBefore: () => Promise<string[]>): Promise<ShadowPlan | null> {
  try {
    const rollout = await footballGridJudge.shadowRollout();
    if (footballGridJudgeCohort(commandInboxId) >= rollout.shadow) return null;
    return { usedBefore: await usedBefore() };
  } catch (error) {
    logger.warn({ err: error, commandInboxId }, 'Football Grid shadow judge could not be planned');
    return null;
  }
}

/** Judges a committed legacy answer again with the active version, on the same pre-attempt state. Log only. */
async function runShadow(inbox: FootballGridCommandInboxRow, plan: ShadowPlan): Promise<void> {
  const input = plan.input!;
  try {
    const versionId = await footballGridEligibilityRepo.getActiveVersion();
    if (!versionId) return;
    const used = plan.usedBefore;
    const startedAt = performance.now();
    let shadow: { outcome: string; playerId: string | null; reason: string; checksum: string };
    try {
      const board = await footballGridJudge.getJudgedBoard(input.content.boardId, versionId);
      const verdict = await judgeAnswer(board, input.cellIndex, input.text, input.pickedPlayerId, async () => used, input.suggestedPlayerId ?? null);
      shadow = { outcome: verdict.outcome, playerId: verdict.playerId, reason: verdict.diagnostics.reason, checksum: board.checksum };
    } catch (error) {
      // Counted as a comparison that could not be made, so it never silently leaves the denominator.
      const reason = error instanceof FootballGridJudgeUnavailableError
        ? String((error.details as { reason?: string } | null)?.reason ?? 'unavailable') : 'error';
      shadow = { outcome: 'error', playerId: null, reason: reason.slice(0, 120), checksum: '' };
    }
    await footballGridEligibilityRepo.insertShadowVerdict({
      commandInboxId: inbox.id,
      matchId: inbox.match_id,
      judgeVersionId: versionId,
      boardId: input.content.boardId,
      cellIndex: input.cellIndex,
      answerKind: input.pickedPlayerId ? 'picked' : 'typed',
      certified: await footballGridEligibilityRepo.isBoardCertified(input.content.boardId, versionId),
      legacy: { outcome: input.legacy.outcome, playerId: input.legacy.playerId, reason: input.legacy.diagnostics.reason, checksum: input.content.checksum },
      shadow,
      usedPlayerIds: used,
      latencyMs: performance.now() - startedAt,
    });
  } catch (error) {
    logger.warn({ err: error, commandInboxId: inbox.id }, 'Football Grid shadow verdict not recorded');
  }
}

/**
 * A pinned match loads its board under its version while the players hand off and count down, so the first answer
 * does not pay that load. Background only: a failure here is retried by the answer itself.
 */
function prewarmMatchBoard(matchId: string): void {
  void footballGridRepo.getMatchJudgePin(matchId)
    .then((pin) => (pin?.judgeVersionId ? footballGridJudge.getJudgedBoard(pin.boardId, pin.judgeVersionId) : null))
    .catch((error: unknown) => logger.warn({ err: error, matchId }, 'Football Grid board could not be pre-warmed'));
}

/** The four options this turn offers for a cell; the same call always returns the same four. */
async function turnOptions(
  matchId: string,
  boardId: string,
  turnNumber: number,
  cellIndex: number,
): Promise<FootballGridOption[] | null> {
  const [content, usedPlayerIds] = await Promise.all([
    getBoardAnswerContent(matchId),
    footballGridRepo.getClaimedPlayerIds(matchId),
  ]);
  // A versioned match offers the version's cells: a right option is right under its pin, a wrong one is wrong.
  const players = content.boardPlayers ?? await getFootballGridBoardPlayers(boardId);
  return buildFootballGridOptions({
    players,
    cellIndex,
    usedPlayerIds: new Set(usedPlayerIds),
    seed: footballGridMatchOptionSeed(matchId, turnNumber, cellIndex),
  });
}

/** A cell can accept several hundred footballers: the reply stops at the best-known ones and says how many there are. */
export const FINISHED_CELL_ANSWERS_MAX = 150;
export interface FootballGridFinishedCellAnswers { total: number; players: FootballGridOption[] }

export { resolvePickedOption } from './football-grid-judge.service.js';

function commandPayloadHash(payload: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function toDomainError(error: unknown): Error {
  if (error instanceof FootballGridRuleError) {
    if (error.code === 'NOT_PARTICIPANT') return new AuthorizationError(error.message);
    if (error.code === 'INVALID_CELL') return new BadRequestError(error.message);
    return new ConflictError(error.message, { gridCode: error.code });
  }
  if (error instanceof Error) {
    if (error.message === 'Football Grid match not found') return new NotFoundError(error.message);
    if (error.message === 'NOT_PARTICIPANT') return new AuthorizationError('Not a Football Grid participant');
    if (error.message === 'LATE_COMMAND') return new ConflictError('Turn deadline has passed', { gridCode: 'LATE_COMMAND' });
    // Not the player's attempt, not a refused one, or the day's five reports are spent: said as such, not as a failure.
    if (error.message === 'ATTEMPT_NOT_REPORTABLE') return new ConflictError('This answer cannot be reported', { gridCode: 'ATTEMPT_NOT_REPORTABLE' });
    if (
      error.message === 'COMMAND_IN_PROGRESS'
      || error.message === 'COMMAND_ID_REUSED'
      || error.message === 'STALE_STATE'
      || error.message === 'INVALID_STATE'
      || error.message === 'NOT_YOUR_TURN'
      || error.message === 'CHALLENGE_PENDING'
    ) {
      return new ConflictError('Football Grid command rejected', { gridCode: error.message });
    }
  }
  return error instanceof Error ? error : new InternalError('Football Grid command failed');
}

async function currentOrThrow(matchId: string): Promise<FootballGridState> {
  const state = await footballGridRepo.loadState(matchId);
  if (!state) throw new NotFoundError('Football Grid match not found');
  return state;
}

function assertBarrierVersion(
  state: FootballGridState,
  userId: string,
  expectedStateVersion: number,
  barrier: 'handoff' | 'ready',
): void {
  if (expectedStateVersion === state.stateVersion) return;
  const peer = state.players.find((player) => player.userId !== userId);
  const peerAlreadyCrossed = peer?.isBot === false && (barrier === 'handoff'
    ? peer.handoffAcknowledged === true
    : peer.ready === true);
  if (peerAlreadyCrossed && expectedStateVersion === state.stateVersion - 1) return;
  throw new ConflictError('Stale Football Grid barrier state', { gridCode: 'STALE_STATE' });
}

/**
 * Nobody (or not everybody) came to a board in time. The first board of a series is then a match that never started.
 * On a later one, whoever is missing walked out of a running series: they lose it, unless both did.
 */
async function noShow(tx: TransactionSql, state: FootballGridState, nowMs: number): Promise<FootballGridState> {
  const missing = state.players.filter((player) => !player.isBot
    && !(state.phase === 'handoff' ? player.handoffAcknowledged : player.ready));
  return missing.length === 1 && await footballGridRepo.isLaterSeriesBoardInTx(tx, state.matchId)
    ? forfeitMatch(state, missing[0].userId, 'disconnect_timeout', nowMs)
    : cancelNoContest(state, 'loading_no_show', nowMs);
}

/** A player leaving a first board they never opened (a cancel that crossed with the pairing) has not played anything. */
async function neverOpened(tx: TransactionSql, state: FootballGridState, userId: string): Promise<boolean> {
  return state.phase === 'handoff'
    && state.players.some((player) => player.userId === userId && !player.handoffAcknowledged)
    && !await footballGridRepo.isLaterSeriesBoardInTx(tx, state.matchId);
}

async function returnDuplicate(inbox: FootballGridCommandInboxRow): Promise<FootballGridCommandResult | null> {
  const attempt = await footballGridRepo.getAttemptForInbox(inbox.id);
  if (!attempt) return null;
  return {
    outcome: attempt.outcome,
    state: await currentOrThrow(inbox.match_id),
    resolvedPlayerId: attempt.resolvedPlayerId,
    attemptId: attempt.attemptId,
    duplicate: true,
  };
}

function replayTerminalCommandError(inbox: FootballGridCommandInboxRow): Error | null {
  if (inbox.status !== 'cancelled' && inbox.status !== 'failed') return null;
  const message = inbox.status === 'failed'
    ? 'Football Grid command could not be completed'
    : inbox.last_error ?? 'Football Grid command was rejected';
  return new ConflictError(message, {
    ...(inbox.result_payload ?? {}),
    gridCode: inbox.result_code ?? (inbox.status === 'failed' ? 'GRID_SERVICE_INTERRUPTION' : 'COMMAND_REJECTED'),
    duplicate: true,
  });
}

/**
 * A typed footballer we know but the square's list lacks gets a live check before he is refused (see
 * football-grid-live-check.ts). Accepted, he is credited like a listed answer; the claim trigger checks the stored
 * decision. A decision already stored for this command stands even when checks have since been switched off. Only a
 * move that would be legal is checked, and bots never type, so only players' answers come here.
 */
async function liveChecked(
  leased: FootballGridCommandInboxRow,
  processingFence: string,
  content: Awaited<ReturnType<typeof getBoardAnswerContent>>,
  judgeVersionId: string,
  resolution: FootballGridResolvedAnswer,
  usedBefore: string[] | null,
  recovering: boolean,
  /** Filled in when the check was about one footballer the game could name. */
  note: { identified: { playerId: string; name: string } | null },
): Promise<FootballGridResolvedAnswer> {
  const unsettled = nameUnsettled(resolution);
  if (!unsettled && (resolution.outcome !== 'wrong' || resolution.diagnostics.reason !== 'recognized_not_in_cell')) return resolution;
  const on = liveCheckOn() && (!unsettled || config.FOOTBALL_GRID_NAME_CHECK === 'on');
  // Only a retried command can have a stored decision; switched off, a first attempt never touches the table (it may
  // not exist yet while the migration rolls out).
  if (!on && leased.retry_count <= 1) return resolution;
  const used = usedBefore ?? await footballGridRepo.getClaimedPlayerIds(leased.match_id);
  let playerId = unsettled ? null : liveCheckCandidate(resolution, used, content.canonicalOf);
  if (!playerId && !unsettled) return resolution;
  const accept = (id: string): FootballGridResolvedAnswer => ({
    ...resolution, outcome: 'correct', playerId: id, aliasId: null, diagnostics: { ...resolution.diagnostics, reason: 'accepted' },
  });
  // Only a missing table (switched off before the migration ran) means "nothing stored"; any other failure is retried,
  // so a stored acceptance can never turn into a miss.
  const stored = await storedLiveCheck(leased.id, processingFence).catch((error: unknown) => {
    if (!on && (error as { code?: string }).code === '42P01') return null;
    throw error;
  });
  if (stored !== null) {
    playerId ??= stored ? await liveCheckedPlayer(leased.id) : null;
    return stored && playerId ? accept(playerId) : resolution;
  }
  // A recovered command is judged without a new check, so recovery never waits on the model.
  if (!on || (recovering && !unsettled)) return resolution;
  const state = await footballGridRepo.loadState(leased.match_id);
  if (!state || state.players.some((player) => player.isBot && player.userId === leased.actor_user_id)) return resolution;
  const cellIndex = leased.cell_index!;
  // Names a model or our records give are spelt as meant: one letter apart is another footballer there.
  const asSpelt = { ...content, renown: undefined };
  const legal = (move: { outcome: 'correct' | 'wrong'; footballPlayerId: string | null }): boolean => {
    try {
      applyResolvedAnswer(state, { userId: leased.actor_user_id, expectedStateVersion: leased.expected_state_version, cellIndex, ...move, nowMs: Date.now() });
      return true;
    } catch {
      return false;
    }
  };
  let found: Extract<NameFinding, { kind: 'unlisted' }> | null = null;
  let until: number | undefined;
  if (unsettled) {
    if (!legal({ outcome: 'wrong', footballPlayerId: null })) return resolution;
    // Whether the interrupted attempt had already found him on the list is not known: the player answers again.
    if (recovering) throw new FootballGridJudgeUnavailableError('name check interrupted');
    until = Date.now() + config.FOOTBALL_GRID_LIVE_CHECK_WAIT_MS;
    const row = state.board.rows[Math.floor(cellIndex / 3)];
    const column = state.board.columns[cellIndex % 3];
    if (!row || !column) return resolution;
    const canonical = (id: string): string => content.canonicalOf?.get(id) ?? id;
    const taken = new Set(used.map(canonical));
    const typed = leased.submitted_text ?? '';
    const finding = await findNamedFootballer({
      resolution, typed, actorUserId: leased.actor_user_id, judgeVersionId, row, column,
      isUsed: (id) => taken.has(canonical(id)),
      judge: (name) => judgeAnswer(asSpelt, cellIndex, name, null, async () => used),
      onRead: () => liveCheckReading(state, { actorUserId: leased.actor_user_id, cellIndex, typed }, until!),
    });
    if (!finding) return resolution;
    if (finding.kind === 'listed') return finding.resolution;
    found = finding;
    playerId = canonical(finding.playerId);
  }
  if (!playerId || !legal({ outcome: 'correct', footballPlayerId: playerId })) return resolution;
  const checked = playerId;
  const context = await liveCheckContext(leased.match_id, checked);
  if (!context.playerName) return resolution;
  note.identified = { playerId: checked, name: context.playerName };
  const accepted = await runFootballGridLiveCheck({
    commandInboxId: leased.id, processingFence, state, policy: context.policy, actorUserId: leased.actor_user_id,
    cellIndex, footballPlayerId: checked, judgeVersionId, playerName: context.playerName, evidence: context.evidence,
    typed: leased.submitted_text ?? '', reviews: context.reviews, locale: leased.locale,
    // A name the model read is never an exact answer: evidence that needs one asks for a searched page instead.
    resolvedExactly: !found && (resolution.diagnostics.method === 'exact' || resolution.diagnostics.method === 'orthographic'),
    born: found?.born ?? null, unsettledName: unsettled, until,
    sameFootballer: async (given) => {
      const name = nameJudged(given, found?.born ?? null);
      if (!name) return false;
      const read = await judgeAnswer(asSpelt, cellIndex, name, null, async () => []);
      if (read.playerId) return read.playerId === checked;
      const { candidatePlayerIds, candidateCount, candidatesTruncated } = read.diagnostics;
      // Asked by his birth year, he may share his name; otherwise it must be his alone.
      return (found?.born ? (read.namesakeIds ?? candidatePlayerIds).includes(checked) : candidateCount === 1 && !candidatesTruncated && candidatePlayerIds[0] === checked);
    },
  });
  return accepted ? accept(checked) : resolution;
}

async function processInbox(
  inbox: FootballGridCommandInboxRow,
  admittedProcessingFence?: string,
): Promise<FootballGridCommandResult> {
  const duplicate = await returnDuplicate(inbox);
  if (duplicate) return duplicate;
  const replayedError = replayTerminalCommandError(inbox);
  if (replayedError) throw replayedError;
  const processingFence = admittedProcessingFence ?? randomUUID();
  const leased = admittedProcessingFence
    && inbox.status === 'processing'
    && inbox.processing_fence === admittedProcessingFence
    ? inbox
    : await footballGridRepo.leaseCommand(inbox.id, processingFence);
  if (!leased) {
    const repeated = await returnDuplicate(inbox);
    if (repeated) return repeated;
    const current = await footballGridRepo.getCommandInbox(inbox.id);
    if (current) {
      const currentDuplicate = await returnDuplicate(current);
      if (currentDuplicate) return currentDuplicate;
      const currentError = replayTerminalCommandError(current);
      if (currentError) throw currentError;
    }
    throw new ConflictError('Football Grid command is already processing', { gridCode: 'COMMAND_IN_PROGRESS' });
  }

  let resolution: FootballGridResolvedAnswer | null = null;
  let gap: GapObservation | null = null;
  let shadow: ShadowPlan | null = null;
  let pinnedVersionId: string | null = null;
  let attempted: FootballGridCommandResult['attempted'];
  const checked: { identified: { playerId: string; name: string } | null } = { identified: null };
  try {
    if (leased.command_type === 'answer') {
      if (leased.cell_index === null || !leased.locale || !leased.submitted_text) {
        throw new BadRequestError('Answer command is incomplete');
      }
      const content = await getBoardAnswerContent(leased.match_id);
      pinnedVersionId = content.judgeVersionId;
      const resolverStartedAt = performance.now();
      // A pick names its footballer by id, so there is nothing to interpret. Only a match that offers options
      // takes one; anywhere else the name is resolved like any typed answer.
      const pickedPlayerId = content.settings.answerMode === 'choice' ? leased.option_player_id ?? null : null;
      // A typed match stores the tapped suggestion in the same place: there it only says which namesake is meant.
      const suggestedPlayerId = content.settings.answerMode === 'choice' ? null : leased.option_player_id ?? null;
      let usedBefore: string[] | null = null;
      resolution = await judgeAnswer(content, leased.cell_index, leased.submitted_text, pickedPlayerId, async () => {
        usedBefore ??= await footballGridRepo.getClaimedPlayerIds(leased.match_id);
        return usedBefore;
      }, suggestedPlayerId);
      appMetrics.footballGridResolverDuration.record(performance.now() - resolverStartedAt);
      if (!content.judgeVersionId) {
        shadow = await planShadow(leased.id, async () => usedBefore ?? footballGridRepo.getClaimedPlayerIds(leased.match_id));
        if (shadow) shadow.input = { content, cellIndex: leased.cell_index, text: leased.submitted_text, pickedPlayerId, suggestedPlayerId, legacy: resolution };
      }
      // Only typed answers: a picked option names its footballer by id, there is no spelling to fix.
      if (!pickedPlayerId) {
        gap = footballGridGap({
          game: 'football_grid', mode: 'realtime', boardId: content.boardId, cellIndex: leased.cell_index,
          context: content.checksum, text: leased.submitted_text, locale: leased.locale,
          reason: resolution.diagnostics.reason, playerId: resolution.playerId,
          candidatePlayerIds: resolution.diagnostics.candidatePlayerIds,
        });
      }
      if (!pickedPlayerId && content.judgeVersionId) {
        resolution = await liveChecked(
          leased, processingFence, content, content.judgeVersionId, resolution, usedBefore, !admittedProcessingFence, checked,
        );
      }
      if (resolution.outcome === 'wrong') attempted = attemptedFootballer(content, resolution, checked.identified, suggestedPlayerId);
    }

    const result = await footballGridRepo.runInTransaction(async (tx) => {
      const loaded = await footballGridRepo.loadStateForUpdateAtDatabaseTime(tx, leased.match_id);
      if (!loaded) throw new NotFoundError('Football Grid match not found');
      const { state: previous, databaseNowMs } = loaded;
      // A pinned version must still be servable when any verdict of it commits, not only an accepted one (the claim
      // trigger only sees those).
      if (pinnedVersionId && !await footballGridEligibilityRepo.assertServableInTx(tx, pinnedVersionId)) {
        throw new FootballGridJudgeUnavailableError('pinned version not servable');
      }
      if (previous.stateVersion !== leased.expected_state_version) {
        throw new ConflictError('Football Grid state changed while command was pending', { gridCode: 'STALE_STATE' });
      }
      // Bots answer from the board itself: their misses are not players' answers.
      if (previous.players.some((player) => player.isBot && player.userId === leased.actor_user_id)) gap = null;
      let next: FootballGridState;
      let outcome: FootballGridCommandResult['outcome'];
      if (leased.command_type === 'pass') {
        outcome = 'pass';
        next = passTurn(previous, leased.actor_user_id, leased.expected_state_version, databaseNowMs);
      } else if (leased.command_type === 'answer' && resolution) {
        outcome = resolution.outcome;
        next = applyResolvedAnswer(previous, {
          userId: leased.actor_user_id,
          expectedStateVersion: leased.expected_state_version,
          cellIndex: leased.cell_index!,
          outcome: resolution.outcome,
          footballPlayerId: resolution.playerId,
          nowMs: databaseNowMs,
          challengeable: await challengeQuizPossible(tx, previous.board, leased.cell_index!, resolution),
        });
      } else {
        throw new BadRequestError('Unsupported Football Grid command');
      }
      const attemptId = await footballGridRepo.finishCommandInTx({
        tx,
        inbox: leased,
        processingFence,
        previous,
        next,
        outcome,
        normalizedText: resolution?.normalizedInput ?? null,
        resolvedPlayerId: resolution?.playerId ?? null,
        aliasId: resolution?.aliasId ?? null,
        resolutionDiagnostics: resolution?.diagnostics ?? null,
        eventType: outcome === 'correct' ? 'cell_claimed' : `turn_${outcome}`,
      });
      return {
        outcome, state: next, resolvedPlayerId: resolution?.playerId ?? null, attemptId, duplicate: false,
        ...(outcome === 'wrong' && resolution ? {
          wrongReason: attempted || resolution.diagnostics.reason === 'recognized_not_in_cell' ? 'no_fit' as const : 'unknown_name' as const,
          ...(attempted ? { attempted } : {}),
        } : {}),
      };
    });
    if (result.state.phase === 'terminal') invalidateBoardAnswerContent(inbox.match_id);
    if (gap) contentGaps.record(gap);
    if (shadow?.input) void runShadow(leased, shadow);
    appMetrics.footballGridCommands.add(1, { outcome: result.outcome, command_type: leased.command_type });
    return result;
  } catch (error) {
    const domainError = toDomainError(error);
    // A judge version that cannot judge right now is a refusal, not a failure: the command is released (the player
    // submits again) and never counts towards the failure budget that ends a match in service interruption.
    if (domainError instanceof BadRequestError || domainError instanceof ConflictError || domainError instanceof AuthorizationError
      || domainError instanceof FootballGridJudgeUnavailableError) {
      const details = domainError instanceof AppError && domainError.details && typeof domainError.details === 'object'
        ? domainError.details as Record<string, unknown>
        : {};
      await footballGridRepo.cancelCommand({
        commandInboxId: inbox.id,
        processingFence,
        reason: domainError.message,
        resultCode: typeof details.gridCode === 'string' ? details.gridCode : domainError.code,
        resultPayload: { ...details, appCode: domainError.code },
      }).catch((cancelError) => {
        logger.error({ cancelError, commandInboxId: inbox.id }, 'Failed to clear rejected Football Grid command');
      });
      // A move that was being checked and is now cancelled sends no new state: tell both players the check is over.
      if (leased.command_type === 'answer') liveCheckEnded(leased.match_id, leased.expected_state_version);
    } else {
      await footballGridRepo.markCommandFailed({
        commandInboxId: inbox.id,
        processingFence,
        errorMessage: domainError.message,
      }).catch((markError) => {
        logger.error({ markError, commandInboxId: inbox.id }, 'Failed to persist Football Grid command failure');
      });
    }
    throw domainError;
  }
}

export const footballGridService = {
  async createMatch(input: {
    pairingToken: string;
    lobbyId?: string | null;
    origin: FootballGridOrigin;
    theme?: string;
    players: Array<GridRankPlayer & { seat: 1 | 2 }>;
    openerUserId: string;
    seriesId?: string | null;
    rematchOfMatchId?: string | null;
    rematchIndex?: number;
    botReservationFence?: number | null;
    /** Series format when this match starts a new series (default best-of-3). */
    seriesFormat?: FootballGridSeriesFormat;
    botRp?: number | null;
    botTier?: string | null;
    botModelVersion?: number | null;
    botConfigVersion?: number | null;
    botRngSeed?: number | null;
    /** Rules for a series this match starts (ignored for a game of an existing series). */
    settings?: FootballGridSettings;
    practice?: boolean;
    afterCreateInTx?: (tx: TransactionSql, matchId: string) => Promise<void>;
  }): Promise<{ state: FootballGridState; created: boolean }> {
    try {
      const created = await footballGridRepo.createMatch({ ...input, lobbyId: input.lobbyId ?? null });
      if (created.created) prewarmMatchBoard(created.state.matchId);
      return created;
    } catch (error) {
      if (error instanceof Error && error.message === 'No published Football Grid board is available') {
        appMetrics.footballGridContentExhaustion.add(1, { origin: input.origin });
      }
      throw error;
    }
  },

  async getState(matchId: string, userId: string): Promise<FootballGridState> {
    const state = await currentOrThrow(matchId);
    if (!state.players.some((player) => player.userId === userId)) {
      throw new AuthorizationError('Not a Football Grid participant');
    }
    return state;
  },

  async acknowledgeHandoff(input: {
    matchId: string;
    userId: string;
    expectedStateVersion: number;
  }): Promise<FootballGridState> {
    try {
      const state = await footballGridRepo.runInTransaction(async (tx) => {
        const previous = await footballGridRepo.loadStateForUpdate(tx, input.matchId);
        if (!previous) throw new NotFoundError('Football Grid match not found');
        const existing = previous.players.find((player) => player.userId === input.userId);
        if (!existing) throw new AuthorizationError('Not a Football Grid participant');
        if (existing.handoffAcknowledged) return previous;
        // A delayed match_found can race the durable handoff deadline. Return
        // the terminal state so realtime delivery can resync/complete the
        // client instead of turning the late acknowledgement into a fatal 409.
        if (previous.phase === 'terminal') return previous;
        if (previous.phase !== 'handoff') {
          throw new ConflictError('Football Grid is no longer awaiting handoff', { gridCode: 'INVALID_STATE' });
        }
        assertBarrierVersion(previous, input.userId, input.expectedStateVersion, 'handoff');
        const nowMs = await footballGridRepo.databaseNowMs(tx);
        const phaseDeadlineMs = Date.parse(previous.phaseDeadlineAt ?? '');
        if (Number.isFinite(phaseDeadlineMs) && nowMs > phaseDeadlineMs) {
          const next = await noShow(tx, previous, nowMs);
          await footballGridRepo.persistStateInTx(tx, previous, next, {
            eventType: 'loading_no_show', eventPayload: { lateUserId: input.userId, phase: 'handoff' },
          });
          return next;
        }
        // Barrier acknowledgements commute: both clients legitimately receive
        // the same version, and either may acquire the row lock first. The
        // phase/participant checks above are the authority; a peer's ACK must
        // not make this participant's ACK stale.
        const next = acknowledgeHandoff(previous, input.userId, previous.stateVersion, nowMs);
        await footballGridRepo.persistStateInTx(tx, previous, next, {
          eventType: 'handoff_acknowledged', eventPayload: { userId: input.userId },
        });
        return next;
      });
      if (state.phase === 'terminal') invalidateBoardAnswerContent(input.matchId);
      return state;
    } catch (error) {
      throw toDomainError(error);
    }
  },

  async markReady(input: {
    matchId: string;
    userId: string;
    commandId: string;
    expectedStateVersion: number;
  }): Promise<FootballGridState> {
    try {
      return await footballGridRepo.runInTransaction(async (tx) => {
        const previous = await footballGridRepo.loadStateForUpdate(tx, input.matchId);
        if (!previous) throw new NotFoundError('Football Grid match not found');
        const existing = previous.players.find((player) => player.userId === input.userId);
        if (!existing) throw new AuthorizationError('Not a Football Grid participant');
        if (existing.ready) return previous;
        if (previous.phase === 'terminal') return previous;
        if (previous.phase !== 'loading') {
          throw new ConflictError('Football Grid is no longer awaiting readiness', { gridCode: 'INVALID_STATE' });
        }
        assertBarrierVersion(previous, input.userId, input.expectedStateVersion, 'ready');
        const nowMs = await footballGridRepo.databaseNowMs(tx);
        const phaseDeadlineMs = Date.parse(previous.phaseDeadlineAt ?? '');
        if (Number.isFinite(phaseDeadlineMs) && nowMs > phaseDeadlineMs) {
          const next = await noShow(tx, previous, nowMs);
          await footballGridRepo.persistStateInTx(tx, previous, next, {
            eventType: 'loading_no_show', eventPayload: { lateUserId: input.userId, phase: 'loading' },
          });
          return next;
        }
        // Readiness is another two-party barrier and therefore commutes for
        // distinct participants while the match remains in `loading`.
        // Only the acknowledgement that starts the countdown needs to know which board of the series this is.
        const starts = previous.players.every((player) => player.ready || player.userId === input.userId);
        const countdownMs = starts && await footballGridRepo.isLaterSeriesBoardInTx(tx, input.matchId)
          ? FOOTBALL_GRID_SERIES_COUNTDOWN_MS
          : FOOTBALL_GRID_COUNTDOWN_MS;
        const next = markReady(previous, input.userId, previous.stateVersion, nowMs, countdownMs);
        await footballGridRepo.persistStateInTx(tx, previous, next, {
          eventType: 'client_ready', eventPayload: { userId: input.userId },
          readyCommand: { userId: input.userId, commandId: input.commandId },
        });
        return next;
      });
    } catch (error) {
      throw toDomainError(error);
    }
  },

  async submitAnswer(input: {
    matchId: string;
    userId: string;
    commandId: string;
    expectedStateVersion: number;
    cellIndex: number;
    text: string;
    locale: 'en' | 'ka' | 'es' | 'tr' | 'ru' | 'pt' | 'de' | 'fr' | 'el' | 'it' | 'id' | 'ar';
    optionPlayerId?: string;
    suggestedPlayerId?: string;
  }): Promise<FootballGridCommandResult> {
    try {
      const processingFence = randomUUID();
      // The inbox has one place for a footballer's id, and a pick-from-four match reads it as the pick. A tapped
      // suggestion is kept only where answers are typed. Asked of the match's own row, never of the board's content:
      // that can take a while to load, and until the answer is admitted the turn's clock is still running.
      const suggestedPlayerId = input.suggestedPlayerId && !input.optionPlayerId
        && await footballGridRepo.getMatchJudgePin(input.matchId).then((match) => match?.settings.answerMode === 'type', () => false)
        ? input.suggestedPlayerId
        : null;
      const inbox = await footballGridRepo.admitCommand({
        matchId: input.matchId,
        actorUserId: input.userId,
        commandId: input.commandId,
        expectedStateVersion: input.expectedStateVersion,
        commandType: 'answer',
        cellIndex: input.cellIndex,
        locale: input.locale,
        submittedText: input.text,
        optionPlayerId: input.optionPlayerId ?? suggestedPlayerId,
        payloadHash: commandPayloadHash({
          matchId: input.matchId,
          cellIndex: input.cellIndex,
          text: input.text,
          locale: input.locale,
          expectedStateVersion: input.expectedStateVersion,
          // Absent for a typed answer, so its hash is what earlier releases computed.
          ...(input.optionPlayerId && { optionPlayerId: input.optionPlayerId }),
          ...(input.suggestedPlayerId && { suggestedPlayerId: input.suggestedPlayerId }),
        }),
        processingFence,
      });
      return await processInbox(inbox, processingFence);
    } catch (error) {
      throw toDomainError(error);
    }
  },

  async pass(input: {
    matchId: string;
    userId: string;
    commandId: string;
    expectedStateVersion: number;
  }): Promise<FootballGridCommandResult> {
    try {
      const processingFence = randomUUID();
      const inbox = await footballGridRepo.admitCommand({
        matchId: input.matchId,
        actorUserId: input.userId,
        commandId: input.commandId,
        expectedStateVersion: input.expectedStateVersion,
        commandType: 'pass',
        payloadHash: commandPayloadHash(input),
        processingFence,
      });
      return await processInbox(inbox, processingFence);
    } catch (error) {
      throw toDomainError(error);
    }
  },

  /**
   * Four footballers to pick from for a cell, for the player to move in a match that offers them. Picking one is
   * an ordinary answer with that footballer's name.
   */
  async getOptions(input: {
    matchId: string;
    userId: string;
    cellIndex: number;
  }): Promise<{ turnNumber: number; stateVersion: number; options: FootballGridOption[] | null }> {
    const state = await currentOrThrow(input.matchId);
    if (!state.players.some((player) => player.userId === input.userId)) {
      throw new AuthorizationError('Not a Football Grid participant');
    }
    if (state.settings.answerMode !== 'choice') {
      throw new ConflictError('This match is played by typing the answer', { gridCode: 'OPTIONS_NOT_OFFERED' });
    }
    if (state.phase !== 'turn' || state.currentPlayerUserId !== input.userId) {
      throw new ConflictError('It is not this player\'s turn', { gridCode: 'NOT_YOUR_TURN' });
    }
    if (state.claims.some((claim) => claim.cellIndex === input.cellIndex)) {
      throw new ConflictError('Cell is already occupied', { gridCode: 'CELL_OCCUPIED' });
    }
    return {
      turnNumber: state.turnNumber,
      stateVersion: state.stateVersion,
      options: await turnOptions(input.matchId, state.board.boardId, state.turnNumber, input.cellIndex),
    };
  },

  /** Every accepted answer of a cell, best known first: only once the board is over, and only to its players. */
  async getFinishedCellAnswers(input: { matchId: string; userId: string; cellIndex: number }): Promise<FootballGridFinishedCellAnswers> {
    const state = await this.getState(input.matchId, input.userId);
    if (state.phase !== 'terminal') throw new ConflictError('This board is still being played', { gridCode: 'INVALID_STATE' });
    const pin = await footballGridRepo.getMatchJudgePin(input.matchId);
    const judged = pin?.judgeVersionId ? await footballGridJudge.getBoardAnswers(pin.boardId, pin.judgeVersionId) : null;
    const players = (judged ?? await getFootballGridBoardPlayers(state.board.boardId)).get(input.cellIndex) ?? [];
    const listed = shownOnes(players).map((player) => ({
      playerId: player.playerId, name: player.name, nameKa: player.nameKa, nameRu: player.nameRu, nameEl: player.nameEl, nameAr: player.nameAr, imageUrl: player.imageUrl,
    }));
    // Footballers the live check accepted are not in the board's list, even one whose square was later taken back.
    const accepted = await liveAcceptedPlayers(input.matchId, input.cellIndex).catch(() => []);
    const unlisted = accepted
      .filter((player) => !players.some((known) => known.playerId === player.playerId))
      .map((player) => ({ ...player, nameKa: null, nameRu: null, nameEl: null, nameAr: null }));
    return { total: players.length + unlisted.length, players: [...unlisted, ...listed].slice(0, FINISHED_CELL_ANSWERS_MAX) };
  },

  /** The finished boards of a match's series up to and including this one, for the result's review. */
  async getSeriesReview(matchId: string, userId: string): Promise<FootballGridState[]> {
    const last = await this.getState(matchId, userId);
    if (last.phase !== 'terminal') throw new ConflictError('This board is still being played', { gridCode: 'INVALID_STATE' });
    const earlier = await footballGridRepo.getEarlierSeriesMatchIds(matchId);
    const states = await Promise.all(earlier.map((id) => footballGridRepo.loadState(id)));
    return [
      ...states.filter((state): state is FootballGridState => state?.phase === 'terminal'
        && state.players.some((player) => player.userId === userId)),
      last,
    ];
  },

  /** Proposes a draw; the offer lapses at the end of the current turn. */
  async offerDraw(input: {
    matchId: string;
    userId: string;
    expectedStateVersion: number;
  }): Promise<FootballGridState> {
    try {
      return await footballGridRepo.runInTransaction(async (tx) => {
        const previous = await footballGridRepo.loadStateForUpdate(tx, input.matchId);
        if (!previous) throw new NotFoundError('Football Grid match not found');
        const next = offerDraw(previous, input.userId, input.expectedStateVersion, await footballGridRepo.databaseNowMs(tx));
        // A durable answer/pass owns the next state transition once admitted.
        // Draw mutations must not clear that fence or invalidate its version.
        if (await footballGridRepo.getPendingCommandIdInTx(tx, input.matchId)) {
          throw new ConflictError('Football Grid command in progress', { gridCode: 'COMMAND_IN_PROGRESS' });
        }
        await footballGridRepo.persistStateInTx(tx, previous, next, {
          eventType: 'draw_offered', eventPayload: { userId: input.userId },
        });
        return next;
      });
    } catch (error) {
      throw toDomainError(error);
    }
  },

  async respondToDraw(input: {
    matchId: string;
    userId: string;
    accept: boolean;
    expectedStateVersion: number;
  }): Promise<FootballGridState> {
    try {
      const state = await footballGridRepo.runInTransaction(async (tx) => {
        const previous = await footballGridRepo.loadStateForUpdate(tx, input.matchId);
        if (!previous) throw new NotFoundError('Football Grid match not found');
        const next = respondToDrawOffer(
          previous, input.userId, input.accept, input.expectedStateVersion, await footballGridRepo.databaseNowMs(tx),
        );
        // A durable answer/pass owns the next state transition once admitted.
        // Draw mutations must not clear that fence or invalidate its version.
        if (await footballGridRepo.getPendingCommandIdInTx(tx, input.matchId)) {
          throw new ConflictError('Football Grid command in progress', { gridCode: 'COMMAND_IN_PROGRESS' });
        }
        await footballGridRepo.persistStateInTx(tx, previous, next, {
          eventType: input.accept ? 'draw_agreed' : 'draw_declined', eventPayload: { userId: input.userId },
        });
        return next;
      });
      if (state.phase === 'terminal') invalidateBoardAnswerContent(input.matchId);
      return state;
    } catch (error) {
      throw toDomainError(error);
    }
  },

  /**
   * "Prove it": doubts the rival's last answer. Builds the quiz from the challenged footballer's own facts and
   * records it with its answer key; the state only ever carries the questions.
   */
  async callChallenge(input: { matchId: string; userId: string; expectedStateVersion: number }): Promise<FootballGridState> {
    if (!config.FOOTBALL_GRID_CHALLENGE_ENABLED) throw new ConflictError('Challenges are switched off', { gridCode: 'CHALLENGE_UNAVAILABLE' });
    try {
      return await footballGridRepo.runInTransaction(async (tx) => {
        const previous = await footballGridRepo.loadStateForUpdate(tx, input.matchId);
        if (!previous) throw new NotFoundError('Football Grid match not found');
        if (!previous.players.some((player) => player.userId === input.userId)) throw new Error('NOT_PARTICIPANT');
        if (previous.stateVersion !== input.expectedStateVersion) throw new Error('STALE_STATE');
        const claim = challengeableClaim(previous, input.userId);
        if (!claim) throw new ConflictError('There is no answer to challenge right now', { gridCode: 'CHALLENGE_UNAVAILABLE' });
        const subject = await footballGridRepo.getChallengeSubjectInTx(tx, claim.footballPlayerId);
        const quiz = subject ? buildChallengeQuiz(subject, cellCriteria(previous.board, claim.cellIndex)) : null;
        if (!quiz) throw new ConflictError('This answer cannot be challenged', { gridCode: 'CHALLENGE_UNAVAILABLE' });
        const next = callChallenge(previous, {
          userId: input.userId, expectedStateVersion: input.expectedStateVersion,
          questions: quiz.questions, playerName: claim.displayName ?? '', nowMs: await footballGridRepo.databaseNowMs(tx),
        });
        if (await footballGridRepo.getPendingCommandIdInTx(tx, input.matchId)) {
          throw new ConflictError('Football Grid command in progress', { gridCode: 'COMMAND_IN_PROGRESS' });
        }
        await footballGridRepo.persistStateInTx(tx, previous, next, {
          eventType: 'challenge_called', eventPayload: { userId: input.userId, cellIndex: claim.cellIndex },
        });
        await footballGridRepo.insertChallengeInTx(tx, {
          matchId: input.matchId, challengerUserId: input.userId, targetUserId: claim.claimantUserId,
          cellIndex: claim.cellIndex, footballPlayerId: claim.footballPlayerId,
          pendingWin: next.challenge?.pendingWin === true, questions: quiz.questions, answerKey: quiz.correct,
        });
        return next;
      });
    } catch (error) {
      throw toDomainError(error);
    }
  },

  /**
   * The challenged player's quiz answers (`userId`), or a bot's stand-in result (`userId` null with `botPasses`).
   * Passed keeps the square; anything else clears it.
   */
  async answerChallenge(input: {
    matchId: string;
    userId: string | null;
    expectedStateVersion: number;
    picks: Array<number | null> | null;
    botPasses?: boolean;
  }): Promise<FootballGridState> {
    if (!config.FOOTBALL_GRID_CHALLENGE_ENABLED) throw new ConflictError('Challenges are switched off', { gridCode: 'NO_CHALLENGE' });
    try {
      const state = await footballGridRepo.runInTransaction(async (tx) => {
        const previous = await footballGridRepo.loadStateForUpdate(tx, input.matchId);
        if (!previous) throw new NotFoundError('Football Grid match not found');
        if (previous.stateVersion !== input.expectedStateVersion) throw new Error('STALE_STATE');
        // Checked before the trial's table is read: with the trial off there is no quiz, and maybe no table.
        if (previous.challenge?.status !== 'quiz') throw new ConflictError('There is no challenge to answer', { gridCode: 'NO_CHALLENGE' });
        // Answers already judged one at a time stand; a whole set sent from an older screen cannot replace them.
        if ((previous.challenge.picks?.length ?? 0) > 0) throw new ConflictError('This quiz is being answered one at a time', { gridCode: 'NO_CHALLENGE' });
        if (input.userId === null && !previous.players.find((player) => player.userId === previous.challenge?.targetUserId)?.isBot) {
          throw new ConflictError('An answer is needed', { gridCode: 'NO_CHALLENGE' });
        }
        const correct = await footballGridRepo.getPendingChallengeKeyInTx(tx, input.matchId);
        if (!correct) throw new ConflictError('There is no challenge to answer', { gridCode: 'NO_CHALLENGE' });
        const passed = input.userId === null ? input.botPasses === true : challengePicksPass(input.picks, correct);
        const next = resolveChallenge(previous, {
          userId: input.userId, expectedStateVersion: input.expectedStateVersion,
          outcome: passed ? 'passed' : 'failed',
          // A bot has no picks of its own: show the right ones when it passes, none when it does not.
          picks: input.userId === null ? (passed ? [...correct] : null) : input.picks,
          correct, nowMs: await footballGridRepo.databaseNowMs(tx),
        });
        if (await footballGridRepo.getPendingCommandIdInTx(tx, input.matchId)) {
          throw new ConflictError('Football Grid command in progress', { gridCode: 'COMMAND_IN_PROGRESS' });
        }
        await footballGridRepo.persistStateInTx(tx, previous, next, {
          eventType: passed ? 'challenge_passed' : 'challenge_failed',
          eventPayload: { cellIndex: previous.challenge?.cellIndex ?? null },
        });
        return next;
      });
      if (state.phase === 'terminal') invalidateBoardAnswerContent(input.matchId);
      return state;
    } catch (error) {
      throw toDomainError(error);
    }
  },

  /**
   * "Prove it", one answer at a time (`question` is the next one). A bot names no option of its own: `botRight` says
   * whether its answer is the right one.
   */
  async pickChallenge(input: {
    matchId: string;
    userId: string;
    expectedStateVersion: number;
    question: number;
    pick: number | null;
    botRight?: boolean;
  }): Promise<FootballGridState> {
    if (!config.FOOTBALL_GRID_CHALLENGE_ENABLED) throw new ConflictError('Challenges are switched off', { gridCode: 'NO_CHALLENGE' });
    try {
      const state = await footballGridRepo.runInTransaction(async (tx) => {
        const previous = await footballGridRepo.loadStateForUpdate(tx, input.matchId);
        if (!previous) throw new NotFoundError('Football Grid match not found');
        if (previous.stateVersion !== input.expectedStateVersion) throw new Error('STALE_STATE');
        if (previous.challenge?.status !== 'quiz') throw new ConflictError('There is no challenge to answer', { gridCode: 'NO_CHALLENGE' });
        const correct = await footballGridRepo.getPendingChallengeKeyInTx(tx, input.matchId);
        if (!correct) throw new ConflictError('There is no challenge to answer', { gridCode: 'NO_CHALLENGE' });
        if (input.pick === null && !previous.players.find((player) => player.userId === previous.challenge?.targetUserId)?.isBot) {
          throw new ConflictError('An answer is needed', { gridCode: 'NO_CHALLENGE' });
        }
        const right = correct[input.question];
        const optionCount = previous.challenge.questions?.[input.question]?.options.length ?? 0;
        const pick = input.pick ?? (input.botRight ? right : Array.from({ length: optionCount }, (_, index) => index).find((index) => index !== right));
        const next = pickChallengeAnswer(previous, {
          userId: input.userId, expectedStateVersion: input.expectedStateVersion, question: input.question,
          pick: pick ?? -1, correct, nowMs: await footballGridRepo.databaseNowMs(tx),
        });
        if (await footballGridRepo.getPendingCommandIdInTx(tx, input.matchId)) {
          throw new ConflictError('Football Grid command in progress', { gridCode: 'COMMAND_IN_PROGRESS' });
        }
        const decided = next.challenge?.status !== 'quiz';
        await footballGridRepo.persistStateInTx(tx, previous, next, {
          eventType: !decided ? 'challenge_picked' : next.challenge?.outcome === 'passed' ? 'challenge_passed' : 'challenge_failed',
          eventPayload: { cellIndex: previous.challenge.cellIndex, question: input.question },
        });
        return next;
      });
      if (state.phase === 'terminal') invalidateBoardAnswerContent(input.matchId);
      return state;
    } catch (error) {
      throw toDomainError(error);
    }
  },

  /** The rival lets a board-winning answer stand without challenging it. */
  async waiveChallenge(input: { matchId: string; userId: string; expectedStateVersion: number }): Promise<FootballGridState> {
    if (!config.FOOTBALL_GRID_CHALLENGE_ENABLED) throw new ConflictError('Challenges are switched off', { gridCode: 'NO_CHALLENGE' });
    try {
      const state = await footballGridRepo.runInTransaction(async (tx) => {
        const previous = await footballGridRepo.loadStateForUpdate(tx, input.matchId);
        if (!previous) throw new NotFoundError('Football Grid match not found');
        const next = waiveChallenge(previous, input.userId, input.expectedStateVersion, await footballGridRepo.databaseNowMs(tx));
        if (await footballGridRepo.getPendingCommandIdInTx(tx, input.matchId)) {
          throw new ConflictError('Football Grid command in progress', { gridCode: 'COMMAND_IN_PROGRESS' });
        }
        await footballGridRepo.persistStateInTx(tx, previous, next, {
          eventType: 'challenge_waived', eventPayload: { userId: input.userId },
        });
        return next;
      });
      if (state.phase === 'terminal') invalidateBoardAnswerContent(input.matchId);
      return state;
    } catch (error) {
      throw toDomainError(error);
    }
  },

  async forfeit(input: {
    matchId: string;
    userId: string;
    expectedStateVersion: number;
  }): Promise<FootballGridState> {
    try {
      return await footballGridRepo.runInTransaction(async (tx) => {
        const previous = await footballGridRepo.loadStateForUpdate(tx, input.matchId);
        if (!previous) throw new NotFoundError('Football Grid match not found');
        if (previous.phase === 'terminal') return previous;
        // A confirmed quit stands even if the state moved on meanwhile (a "Prove it" answer, say): the player
        // already closed the game and nothing would ask them again.
        const nowMs = await footballGridRepo.databaseNowMs(tx);
        const unopened = await neverOpened(tx, previous, input.userId);
        const next = unopened
          ? cancelNoContest(previous, 'loading_no_show', nowMs)
          : forfeitMatch(previous, input.userId, 'forfeit', nowMs);
        await footballGridRepo.persistStateInTx(tx, previous, next, {
          eventType: unopened ? 'left_before_opening' : 'player_forfeited', eventPayload: { userId: input.userId },
        });
        return next;
      });
    } catch (error) {
      throw toDomainError(error);
    }
  },

  /**
   * The player cancelled a search that had just been paired: the match it made is called off at once, so the other
   * player does not wait out the opening. Null when that search made no match, or the player already opened it.
   * `sameSearch`: a restored search carries a new id, and its cancel may name the old one.
   */
  async callOffForCancelledSearch(input: { userId: string; searchId: string; sameSearch?: (a: string, b: string) => Promise<boolean> }): Promise<FootballGridState | null> {
    const matchId = await footballGridRepo.getActiveMatchIdForUser(input.userId);
    const searchId = matchId && await footballGridRepo.getSearchOfMatch(matchId, input.userId);
    if (!matchId || !searchId || !(searchId === input.searchId || await input.sameSearch?.(searchId, input.searchId))) return null;
    return this.callOffUnopened({ userId: input.userId, matchId });
  },

  /** Ends a match its player never opened, for nobody's loss. Null once they did (in another tab, say): then only a real quit ends it. */
  async callOffUnopened(input: { userId: string; matchId: string }): Promise<FootballGridState | null> {
    return footballGridRepo.runInTransaction(async (tx) => {
      const previous = await footballGridRepo.loadStateForUpdate(tx, input.matchId);
      if (!previous || !await neverOpened(tx, previous, input.userId)) return null;
      const next = cancelNoContest(previous, 'loading_no_show', await footballGridRepo.databaseNowMs(tx));
      await footballGridRepo.persistStateInTx(tx, previous, next, {
        eventType: 'left_before_opening', eventPayload: { userId: input.userId },
      });
      return next;
    });
  },

  async handlePhaseDeadline(
    matchId: string,
    expectedStateVersion: number,
    presenceReconciled = false,
  ): Promise<{
    state: FootballGridState;
    deferred: boolean;
    turnResolution: { actorUserId: string; outcome: 'timeout' } | null;
  }> {
    const result = await footballGridRepo.runInTransaction(async (tx) => {
      const previous = await footballGridRepo.loadStateForUpdate(tx, matchId);
      if (!previous) throw new NotFoundError('Football Grid match not found');
      if (previous.phase === 'terminal' || previous.stateVersion !== expectedStateVersion) {
        return { state: previous, deferred: false, turnResolution: null };
      }
      const needsPresenceFence = previous.phase === 'countdown'
        || (
          previous.phase === 'turn'
          && previous.players.some((player) => !player.isBot && player.userId === previous.currentPlayerUserId)
        );
      if (needsPresenceFence && !presenceReconciled) {
        throw new InternalError('Football Grid deadline requires presence reconciliation');
      }
      const nowMs = await footballGridRepo.databaseNowMs(tx);
      const deadlineMs = Date.parse(previous.phaseDeadlineAt ?? '');
      if (Number.isFinite(deadlineMs) && deadlineMs > nowMs) {
        return { state: previous, deferred: true, turnResolution: null };
      }
      if (await footballGridRepo.getPendingCommandIdInTx(tx, matchId)) {
        return { state: previous, deferred: true, turnResolution: null };
      }
      let next: FootballGridState;
      let eventType: string;
      let turnResolution: { actorUserId: string; outcome: 'timeout' } | null = null;
      appMetrics.footballGridPhaseTimeouts.add(1, { phase: previous.phase });
      if (previous.phase === 'handoff' || previous.phase === 'loading') {
        next = await noShow(tx, previous, nowMs);
        eventType = 'loading_no_show';
      } else if (previous.phase === 'countdown') {
        next = startTurnAfterCountdown(previous, previous.stateVersion, nowMs);
        eventType = 'turn_started';
      } else if (previous.phase === 'turn') {
        const actor = previous.currentPlayerUserId;
        if (previous.challenge?.status === 'window' || previous.challenge?.status === 'quiz') {
          // "Prove it": an unused window lets the win stand; an unanswered quiz clears the square. Not a turn timeout.
          const quiz = previous.challenge.status === 'quiz';
          const challengeCorrect = quiz ? await footballGridRepo.getPendingChallengeKeyInTx(tx, matchId) ?? [] : [];
          next = expireTurn(previous, previous.stateVersion, nowMs, { challengeCorrect });
          eventType = quiz ? 'challenge_timeout' : 'challenge_window_closed';
        } else {
        const hadActivity = actor
          ? await footballGridRepo.hasTurnActivityInTx(tx, matchId, actor, previous.turnNumber)
          : false;
        next = expireTurn(previous, previous.stateVersion, nowMs, { hadActivity });
        eventType = next.phase === 'terminal'
          ? (next.completionReason === 'no_action_timeouts' ? 'no_action_forfeit' : 'turn_limit_reached')
          : 'turn_timeout';
        turnResolution = actor ? { actorUserId: actor, outcome: 'timeout' } : null;
        }
      } else if (previous.phase === 'paused') {
        const absent = await footballGridRepo.listAbsentParticipantsInTx(tx, matchId);
        if (absent.length === 0) return { state: previous, deferred: false, turnResolution: null };
        if (absent.length === 2) {
          next = cancelNoContest(previous, 'simultaneous_disconnect', nowMs);
          eventType = 'simultaneous_disconnect';
        } else {
          next = forfeitMatch(previous, absent[0].userId, 'disconnect_timeout', nowMs);
          eventType = 'disconnect_forfeit';
        }
      } else if (previous.phase === 'service_interruption') {
        // The interruption pause carries its own deadline. If command recovery
        // has not resumed the match by now, end it cleanly rather than leaving
        // both players stranded until the stale-match sweeper acts.
        next = cancelNoContest(previous, 'administrative_cancel', nowMs);
        eventType = 'service_interruption_cancelled';
      } else {
        return { state: previous, deferred: false, turnResolution: null };
      }
      await footballGridRepo.persistStateInTx(tx, previous, next, { eventType });
      return { state: next, deferred: false, turnResolution };
    });
    if (result.state.phase === 'terminal') invalidateBoardAnswerContent(matchId);
    return result;
  },

  async reconcileDisconnected(matchId: string, userId: string, expectedPresenceGeneration?: number): Promise<{
    state: FootballGridState;
    deferred: boolean;
  }> {
    return footballGridRepo.runInTransaction(async (tx) => {
      const previous = await footballGridRepo.loadStateForUpdate(tx, matchId);
      if (!previous) throw new NotFoundError('Football Grid match not found');
      if (previous.phase === 'terminal') return { state: previous, deferred: false };
      // An already-admitted on-time command owns turn advancement. Do not even
      // mark DB absence until it commits, otherwise the pause version bump
      // would cancel that durable command as stale.
      if (await footballGridRepo.getPendingCommandIdInTx(tx, matchId)) {
        return { state: previous, deferred: true };
      }
      const nowMs = await footballGridRepo.databaseNowMs(tx);
      const presence = await footballGridRepo.markParticipantAbsentInTx(tx, matchId, userId, expectedPresenceGeneration);
      if (presence.changed) {
        appMetrics.footballGridPresenceTransitions.add(1, { transition: 'disconnected', phase: previous.phase });
      }
      // During the handoff/loading barriers the existing no-show deadline is
      // authoritative. Record absence for multi-socket correctness, but do not
      // replace that deadline with the in-game reconnect pause state.
      if (previous.phase === 'handoff' || previous.phase === 'loading') {
        return { state: previous, deferred: false };
      }
      if (!presence.changed && !presence.absentUserIds.includes(userId)) {
        return { state: previous, deferred: false };
      }
      if (!presence.changed && previous.status === 'paused') {
        return { state: previous, deferred: false };
      }
      const candidateDeadline = nowMs + Math.min(FOOTBALL_GRID_RECONNECT_MS, presence.userPauseBudgetMs);
      const next = previous.status === 'paused'
        ? shortenDisconnectPause(previous, candidateDeadline)
        : pauseForDisconnect(previous, nowMs, candidateDeadline);
      await footballGridRepo.persistStateInTx(tx, previous, next, {
        eventType: 'player_disconnected', eventPayload: { userId, absentCount: presence.absentUserIds.length },
      });
      return { state: next, deferred: false };
    });
  },

  async markDisconnected(matchId: string, userId: string, expectedPresenceGeneration?: number): Promise<FootballGridState> {
    return (await this.reconcileDisconnected(matchId, userId, expectedPresenceGeneration)).state;
  },

  async markReconnected(matchId: string, userId: string): Promise<FootballGridState> {
    return footballGridRepo.runInTransaction(async (tx) => {
      let previous = await footballGridRepo.loadStateForUpdate(tx, matchId);
      if (!previous) throw new NotFoundError('Football Grid match not found');
      if (previous.phase === 'terminal') return previous;
      const nowMs = await footballGridRepo.databaseNowMs(tx);
      const reconnectDeadlineMs = Date.parse(previous.reconnectDeadlineAt ?? previous.phaseDeadlineAt ?? '');
      if (
        previous.status === 'paused'
        && Number.isFinite(reconnectDeadlineMs)
        && nowMs > reconnectDeadlineMs
      ) {
        const absent = await footballGridRepo.listAbsentParticipantsInTx(tx, matchId);
        const next = absent.length === 2
          ? cancelNoContest(previous, 'simultaneous_disconnect', nowMs)
          : absent.length === 1
            ? forfeitMatch(previous, absent[0].userId, 'disconnect_timeout', nowMs)
            : previous;
        if (next !== previous) {
          await footballGridRepo.persistStateInTx(tx, previous, next, {
            eventType: absent.length === 2 ? 'simultaneous_disconnect' : 'disconnect_forfeit',
            eventPayload: { lateReconnectUserId: userId },
          });
        }
        return next;
      }
      const presence = await footballGridRepo.markParticipantPresentInTx(tx, matchId, userId);
      if (!presence.changed && previous.status !== 'paused') return previous;
      if (presence.changed) appMetrics.footballGridPresenceTransitions.add(1, { transition: 'reconnected', phase: previous.phase });
      previous = (await footballGridRepo.loadStateForUpdate(tx, matchId)) ?? previous;
      if (previous.phase === 'service_interruption') return previous;
      if (previous.status !== 'paused') return previous;
      if (presence.absentUserIds.length > 0) {
        // The other one is still away: from here only their own time counts, not what was left of this player's.
        const [away] = await footballGridRepo.listAbsentParticipantsInTx(tx, matchId);
        if (!away || previous.phase !== 'paused') return previous;
        const own = new Date(away.absentSince).getTime() + Math.min(FOOTBALL_GRID_RECONNECT_MS, away.pauseBudgetRemainingMs);
        const waiting = retimeDisconnectPause(previous, own);
        if (waiting.stateVersion !== previous.stateVersion) {
          await footballGridRepo.persistStateInTx(tx, previous, waiting, {
            eventType: 'pause_retimed', eventPayload: { returnedUserId: userId, awayUserId: away.userId },
          });
        }
        return waiting;
      }
      const next = resumeAfterReconnect(previous, nowMs);
      await footballGridRepo.persistStateInTx(tx, previous, next, {
        eventType: 'match_resumed', eventPayload: { userId },
      });
      return next;
    });
  },

  async reportMissingAnswer(attemptId: string, userId: string): Promise<string> {
    try {
      return await footballGridRepo.reportMissingAnswer(attemptId, userId);
    } catch (error) {
      throw toDomainError(error);
    }
  },

  async cancelAdministratively(matchId: string, options: { olderThanMs?: number } = {}): Promise<FootballGridState> {
    const state = await footballGridRepo.runInTransaction(async (tx) => {
      const previous = await footballGridRepo.loadStateForUpdate(tx, matchId);
      if (!previous) throw new NotFoundError('Football Grid match not found');
      if (previous.phase === 'terminal') return previous;
      if (options.olderThanMs !== undefined
        && !await footballGridRepo.isStaleInTransaction(tx, matchId, options.olderThanMs)) return previous;
      const next = cancelNoContest(previous, 'administrative_cancel', await footballGridRepo.databaseNowMs(tx));
      await footballGridRepo.persistStateInTx(tx, previous, next, { eventType: 'administrative_cancel' });
      return next;
    });
    if (state.phase === 'terminal') invalidateBoardAnswerContent(matchId);
    return state;
  },

  /**
   * Atomic decision for a player re-entering matchmaking while an unfinished
   * match exists. Row-locks the match so a concurrent deadline advance cannot
   * turn an un-started bot match into a live one mid-cancel (and vice versa).
   */
  async resolveStaleMatchOnSearchStart(input: {
    matchId: string;
    userId: string;
  }): Promise<'cancelled' | 'resumable' | 'gone'> {
    return footballGridRepo.runInTransaction(async (tx) => {
      const previous = await footballGridRepo.loadStateForUpdate(tx, input.matchId);
      if (!previous || previous.phase === 'terminal') return 'gone';
      const opponent = previous.players.find((player) => player.userId !== input.userId);
      const notYetStarted = previous.phase === 'handoff'
        || previous.phase === 'loading'
        || previous.phase === 'countdown';
      if (!(notYetStarted && opponent?.isBot)) return 'resumable';
      // A series under way is not abandoned by searching again: its next board is still theirs to play or give up.
      if (await footballGridRepo.isLaterSeriesBoardInTx(tx, input.matchId)) return 'resumable';
      const next = cancelNoContest(previous, 'administrative_cancel', await footballGridRepo.databaseNowMs(tx));
      await footballGridRepo.persistStateInTx(tx, previous, next, {
        eventType: 'administrative_cancel',
        eventPayload: { userId: input.userId, reason: 'abandoned_before_start' },
      });
      return 'cancelled';
    });
  },

  async recoverPendingCommand(inbox: FootballGridCommandInboxRow): Promise<FootballGridCommandResult> {
    return processInbox(inbox);
  },
};
