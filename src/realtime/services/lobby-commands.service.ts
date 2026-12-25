import { declares, declaresRoomOptions, GATED_LOBBY_GAMES, isGated, MEMBERS_NEED_RELOAD_MESSAGE, membersCanDraw, NEEDS_RELOAD_CODE, NEEDS_RELOAD_MESSAGE, roomOptionsKey, roomOptionsToken } from '../client-games.js';
import type { LobbySeenGame, MatchVariant } from '../socket.types.js';
import { hasCapability } from '../../modules/users/capabilities.js';
import { allowGuestOperation } from '../../modules/guest/guest-rate-limit.js';
import { guestCompatibleInitialMode, normalizedModeForMemberCount, validateGuestLobby } from './lobby-guest-rules.js';
import type { QuizballServer, QuizballSocket } from '../socket-server.js';
import type {
  LobbyCreateResult,
  LobbyGameMode,
  LobbyJoinByCodeResult,
  LobbyJoinRoomInfo,
  LobbyLeaveResult,
  SessionBlockedPayload,
} from '../socket.types.js';
import { lobbiesRepo } from '../../modules/lobbies/lobbies.repo.js';
import { lobbiesService } from '../../modules/lobbies/lobbies.service.js';
import { MIN_QUESTIONS_PER_CATEGORY } from '../../modules/lobbies/lobbies.constants.js';
import { categoriesRepo } from '../../modules/categories/categories.repo.js';
import { canOffer, marketsService } from '../../modules/markets/index.js';
import {
  matchesService,
  PARTY_QUIZ_TOTAL_QUESTIONS,
} from '../../modules/matches/matches.service.js';
import { acquireLock, releaseLock, startLockHeartbeat } from '../locks.js';
import { wasKicked } from '../lobby-kicks.js';
import { logger } from '../../core/logger.js';
import { recordRoomLifecycle } from '../../core/room-lifecycle.js';
import { beginMatchForLobby } from './match-realtime.service.js';
import {
  attachUserSocketsToLobby,
  emitLobbyState,
  generateInviteCode,
  generateLobbyName,
  maxMembersForFriendlyGameMode,
  normalizeFriendlyGameMode,
  playableMembersForFriendlyGameMode,
  syncFriendlyLobbyModeForMemberCountLocked,
} from '../lobby-utils.js';
import { startAuctionMatchFromLobby } from './lobby-auction-start.service.js';
import { auctionContentService } from '../../modules/auction/auction-content.service.js';
import type { AuctionContentLocale } from '../../modules/auction/auction-content.repo.js';
import { startFootballGridMatchFromLobby } from './lobby-football-grid-start.service.js';
import { startDuelMatchFromLobby } from './lobby-duel-start.service.js';
import { isDuelGame } from '../../modules/duel/duel.config.js';
import type { DuelGameId } from '../../modules/duel/duel.types.js';
import { isRoomGame, type RoomGameId } from '../../modules/room/room.types.js';
import { soloZoneBotStart, startRoomMatchFromLobby } from './lobby-room-start.service.js';
import { roomService } from '../../modules/room/room.service.js';
import { isValidHostStartShape, LOBBY_MODES, lobbyModeUnavailable } from '../../modules/lobbies/lobby-modes.js';
import { config } from '../../core/config.js';
import { warmupRealtimeService } from './warmup-realtime.service.js';
import { userSessionGuardService } from './user-session-guard.service.js';
import {
  startDraft,
  tryAcquireDraftStartGuard,
  releaseDraftStartGuard,
} from './lobby-draft-start.service.js';
import { startRankedAiForUser } from './lobby-ranked-ai.service.js';
import { oldQuizRetiredFor } from '../../modules/room/room.config.js';
import {
  acquireLobbyLockWithRetry,
  closeLobbyIfEmpty,
  isRankedAiLobby,
  releaseRankedAiLobbyMemberSafely,
  resolveLobbyId,
} from './lobby-lifecycle.helpers.js';
import { removeUserFromLobbySockets, transferHostIfNeeded } from './lobby-membership.helpers.js';

/** Whether a friendly lobby's member count is a legal host-start shape for the mode (lobby-modes.ts). */
function isValidFriendlyStartShape(
  friendlyMode: ReturnType<typeof normalizeFriendlyGameMode>,
  memberCount: number,
  roomGame?: unknown,
): boolean {
  // The one shape below every game's minimum: a host alone starting zone match against the bot.
  if (friendlyMode === 'room_game' && soloZoneBotStart(roomGame, memberCount)) return true;
  return isValidHostStartShape(friendlyMode, memberCount, roomGame);
}

const JOIN_BY_CODE_LOCK_WAIT_MS = 3500;
const SETTINGS_LOCK_WAIT_MS = 3500;
const MATCH_START_LOCK_WAIT_MS = 5000;

/** Only a running match is final. A check that could not be made is worth another try. */
function entryRefusal(reason: SessionBlockedPayload['reason'] | undefined) {
  return reason === 'QUEUE_UNAVAILABLE'
    ? { code: 'TRANSITION_IN_PROGRESS', retryable: true } as const
    : { code: 'ALREADY_IN_LOBBY', retryable: false } as const;
}

export async function createLobby(
  io: QuizballServer,
  socket: QuizballSocket,
  payload: {
    mode: 'friendly' | 'ranked';
    isPublic?: boolean;
    gameMode?: 'football_grid' | 'auction' | 'duel' | 'room_game';
    duelGame?: DuelGameId;
    roomGame?: RoomGameId;
    automatic?: boolean;
    correlationId?: string;
  }
): Promise<LobbyCreateResult> {
  const userId = socket.data.user.id;
  const correlationId = payload.correlationId ?? 'missing';
  // Refused before any session cleanup: a disabled mode must not evict the host from a room they are already in.
  const unavailable = payload.mode === 'friendly' && payload.gameMode
    ? lobbyModeUnavailable(payload.gameMode, payload.gameMode === 'room_game' ? payload.roomGame : payload.duelGame)
    : null;
  if (payload.mode === 'friendly' && !payload.gameMode && socket.data.user.is_guest && !config.AUCTION_ENABLED && !config.FOOTBALL_GRID_LOBBY_ENABLED) {
    return { ok: false, code: 'ROOM_GAME_UNAVAILABLE', message: 'No guest default is available', retryable: false, correlationId };
  }
  if (unavailable) {
    return { ok: false, code: unavailable.code, message: unavailable.message, retryable: false, correlationId };
  }
  if (payload.mode === 'ranked' && oldQuizRetiredFor(socket.data)) {
    return { ok: false, code: NEEDS_RELOAD_CODE, message: NEEDS_RELOAD_MESSAGE, retryable: false, correlationId };
  }
  // The game, and any newer version every match of it needs (a zone match: zone_match@2).
  if (payload.gameMode === 'room_game'
    && (!declares(socket.data, payload.roomGame) || !declaresRoomOptions(socket.data, { room_game: payload.roomGame, room_options: null }))) {
    return { ok: false, code: NEEDS_RELOAD_CODE, message: NEEDS_RELOAD_MESSAGE, retryable: false, correlationId };
  }
  const duelGame = payload.gameMode === 'duel' && isDuelGame(payload.duelGame) ? payload.duelGame : null;
  const roomGame = payload.gameMode === 'room_game' && isRoomGame(payload.roomGame) ? payload.roomGame : null;
  let result: LobbyCreateResult | null = null;
  const completed = await userSessionGuardService.runWithUserTransitionLock(
    io,
    socket,
    async () => {
      const prepared = await userSessionGuardService.prepareForLobbyEntry(io, userId, { automatic: payload.automatic });
      if (!prepared.ok) {
        userSessionGuardService.emitBlocked(socket, {
          reason: prepared.reason ?? 'ACTIVE_MATCH',
          message: prepared.message ?? 'You are already in an active match',
          stateSnapshot: prepared.snapshot,
        });
        const refusal = entryRefusal(prepared.reason);
        socket.emit('error', {
          code: refusal.code,
          message: prepared.message ?? 'You are already in an active match',
          meta: { stateSnapshot: prepared.snapshot },
        });
        result = {
          ok: false,
          ...refusal,
          message: prepared.message ?? 'You are already in an active match',
          correlationId,
          stateSnapshot: prepared.snapshot,
        };
        return;
      }

      if (payload.mode === 'ranked') {
        if (!hasCapability(socket.data.user, 'rankedEntry')) {
          result = { ok: false, code: 'CAPABILITY_REQUIRED', message: 'An account is required to play ranked', retryable: false, correlationId };
          return;
        }
        logger.info({ userId, correlationId }, 'Lobby create (ranked AI simulation) requested');
        await startRankedAiForUser(io, userId);
        result = {
          ok: true,
          lobbyId: null,
          inviteCode: null,
          correlationId,
        };
        return;
      }

      const hostIsGuest = socket.data.user.is_guest === true;
      // Drain: provisioning off closes NEW guest rooms (live rooms may finish).
      if (hostIsGuest && !config.GUEST_LOBBIES_PROVISIONING_ENABLED) {
        result = { ok: false, code: 'CAPABILITY_REQUIRED', message: 'Guest rooms are closed right now', retryable: false, correlationId };
        return;
      }
      if (hostIsGuest && !(await allowGuestOperation(`user:${userId}`, 'lobby_create'))) {
        result = { ok: false, code: 'RATE_LIMITED', message: 'Too many rooms created. Please wait a while.', retryable: true, correlationId };
        return;
      }
      const inviteCode = generateInviteCode(6);
      const displayName = generateLobbyName();
      // A requested mode opens the room in it; otherwise Auction (owner 2026-12-16, guest-playable) while it is on,
      // else (and for the store app, whose room screen opens on the quiz) the repo default (friendly_possession), which is locked for guests, so a guest host opens in a playable mode.
      const initialGameMode = payload.gameMode ?? (config.AUCTION_ENABLED && !socket.data.legacyClient ? 'auction' : hostIsGuest ? guestCompatibleInitialMode() : undefined);
      const lobby = await lobbiesRepo.createLobby({
        mode: 'friendly',
        hostUserId: userId,
        inviteCode,
        isPublic: payload.isPublic ?? false,
        displayName,
        ...(initialGameMode ? { gameMode: initialGameMode } : {}),
        duelGame: initialGameMode === 'duel' ? duelGame : null,
        roomGame: initialGameMode === 'room_game' ? roomGame : null,
      });

      await lobbiesRepo.addMember(lobby.id, userId, false);
      await attachUserSocketsToLobby(io, userId, lobby.id);

      const redactedInvite = inviteCode ? `${inviteCode.slice(0, 2)}***` : null;
      logger.debug(
        { lobbyId: lobby.id, hostUserId: userId, inviteCode: redactedInvite, correlationId },
        'Lobby created'
      );
      await emitLobbyState(io, lobby.id, { correlationId, operation: 'lobby:create' });
      result = {
        ok: true,
        lobbyId: lobby.id,
        inviteCode,
        correlationId,
      };
    },
    {
      code: 'TRANSITION_IN_PROGRESS',
      message: 'Lobby state transition is in progress. Please retry.',
      operation: 'lobby:create',
    }
  );
  if (!completed) {
    const snapshot = await userSessionGuardService.resolveState(userId);
    return {
      ok: false,
      code: 'TRANSITION_IN_PROGRESS',
      message: 'Lobby state transition is in progress. Please retry.',
      retryable: true,
      correlationId,
      stateSnapshot: snapshot,
    };
  }

  await userSessionGuardService.emitState(io, userId);
  return result ?? {
    ok: false,
    code: 'LOBBY_CREATE_ERROR',
    message: 'Failed to create lobby',
    retryable: true,
    correlationId,
  };
}

const ROOM_INFO_CODES = new Set(['LOBBY_NOT_FOUND', 'LOBBY_FULL', 'LOBBY_MODE_REQUIRES_ACCOUNT', 'LOBBY_GUEST_LIMIT']);
const ROOM_INFO_DEADLINE_MS = 1_000;
const UNKNOWN_ROOM: LobbyJoinRoomInfo = { roomState: 'unknown', gameMode: null, duelGame: null, roomGame: null, hostNickname: null };

async function describeInviteRoomBounded(inviteCode: string, games: readonly string[] | undefined): Promise<LobbyJoinRoomInfo> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<LobbyJoinRoomInfo>((resolve) => {
    timer = setTimeout(() => resolve(UNKNOWN_ROOM), ROOM_INFO_DEADLINE_MS);
    timer.unref?.();
  });
  try {
    const room = await Promise.race([describeInviteRoom(inviteCode), deadline]);
    // Never name a game this tab cannot draw.
    return declares({ games }, room.roomGame) ? room : { ...room, roomGame: null, gameMode: null };
  } finally {
    clearTimeout(timer);
  }
}

/** The room behind a refused invite code; never fails the refusal itself. */
async function describeInviteRoom(inviteCode: string): Promise<LobbyJoinRoomInfo> {
  try {
    const row = await lobbiesRepo.findFriendlyRoomByInviteCode(inviteCode);
    if (!row) return UNKNOWN_ROOM;
    // Classic closes its waiting lobby on handoff, while its linked match is still playing.
    const roomState = row.status === 'active' || row.has_active_match ? 'in_progress' : row.status === 'waiting' ? 'open' : 'ended';
    return { roomState, gameMode: row.game_mode, duelGame: row.duel_game, roomGame: row.room_game ?? null, hostNickname: row.host_nickname };
  } catch (error) {
    logger.warn({ error, inviteCode: `${inviteCode.slice(0, 2)}***` }, 'Invite room lookup failed');
    return UNKNOWN_ROOM;
  }
}

export async function joinByCode(
  io: QuizballServer,
  socket: QuizballSocket,
  inviteCode: string,
  correlationId = 'missing',
  challenge?: { lobbyId: string; hostId: string },
  automatic = false
): Promise<LobbyJoinByCodeResult> {
  const userId = socket.data.user.id;
  const normalizedCode = inviteCode.toUpperCase();
  let result: LobbyJoinByCodeResult | null = null;

  const completed = await userSessionGuardService.runWithUserTransitionLock(
    io,
    socket,
    async () => {
      const inviteLobby = await lobbiesRepo.getByInviteCode(normalizedCode);
      if (!inviteLobby) {
        const snapshot = await userSessionGuardService.resolveState(userId);
        result = {
          ok: false,
          code: 'LOBBY_NOT_FOUND',
          message: 'Invalid invite code',
          retryable: false,
          correlationId,
          stateSnapshot: snapshot,
        };
        return;
      }

      const refuseKicked = () => {
        const message = 'The host removed you from this room';
        logger.info({ lobbyId: inviteLobby.id, userId }, 'Lobby join refused: removed by the host');
        socket.emit('error', { code: 'LOBBY_KICKED', message, meta: { inviteCode: normalizedCode } });
        result = { ok: false, code: 'LOBBY_KICKED', message, retryable: false, correlationId };
      };
      // Asked before the player's current room or search is given up for this one; decided again under the lock.
      if (await wasKicked(inviteLobby.id, userId)
        && !(await lobbiesRepo.listMembersWithUser(inviteLobby.id)).some((member) => member.user_id === userId)) {
        refuseKicked();
        return;
      }

      const prepared = await userSessionGuardService.prepareForLobbyEntry(io, userId, {
        keepWaitingLobbyId: inviteLobby.id,
        requireIdle: !!challenge,
        automatic,
      });
      if (!prepared.ok) {
        userSessionGuardService.emitBlocked(socket, {
          reason: prepared.reason ?? 'ACTIVE_MATCH',
          message: prepared.message ?? 'You are already in an active match',
          stateSnapshot: prepared.snapshot,
        });
        const refusal = entryRefusal(prepared.reason);
        socket.emit('error', {
          code: refusal.code,
          message: prepared.message ?? 'You are already in an active match',
          meta: { stateSnapshot: prepared.snapshot, inviteCode: normalizedCode },
        });
        result = {
          ok: false,
          ...refusal,
          message: prepared.message ?? 'You are already in an active match',
          correlationId,
          stateSnapshot: prepared.snapshot,
        };
        return;
      }

      const lobbyLockKey = `lock:lobby:${inviteLobby.id}`;
      const lobbyLock = await acquireLobbyLockWithRetry(inviteLobby.id, 3000, JOIN_BY_CODE_LOCK_WAIT_MS);
      if (!lobbyLock.acquired || !lobbyLock.token) {
        socket.emit('error', {
          code: 'TRANSITION_IN_PROGRESS',
          message: 'Lobby transition in progress. Please retry.',
          meta: { inviteCode: normalizedCode },
        });
        result = {
          ok: false,
          code: 'TRANSITION_IN_PROGRESS',
          message: 'Lobby transition in progress. Please retry.',
          retryable: true,
          correlationId,
        };
        return;
      }

      try {
        // Re-read target lobby after lock to avoid stale code -> deleted lobby race.
        const lobby = await lobbiesRepo.getById(inviteLobby.id);
        if (
          !lobby ||
          lobby.status !== 'waiting' ||
          lobby.mode !== 'friendly' ||
          !lobby.invite_code ||
          (challenge && (lobby.id !== challenge.lobbyId || lobby.host_user_id !== challenge.hostId)) ||
          lobby.invite_code.toUpperCase() !== normalizedCode
        ) {
          result = {
            ok: false,
            code: 'LOBBY_NOT_FOUND',
            message: 'Lobby no longer exists',
            retryable: false,
            correlationId,
            stateSnapshot: prepared.snapshot,
          };
          return;
        }

        // A room playing a game this tab cannot draw: refused before anything is sent about it.
        if (!declares(socket.data, lobby.game_mode === 'room_game' ? lobby.room_game : null) || !declaresRoomOptions(socket.data, lobby)) {
          logger.info({ code: NEEDS_RELOAD_CODE, game: lobby.room_game, requiredCapability: roomOptionsToken(lobby) ?? lobby.room_game }, 'Lobby join refused: client does not support this game or option');
          socket.emit('error', { code: NEEDS_RELOAD_CODE, message: NEEDS_RELOAD_MESSAGE, meta: { inviteCode: normalizedCode } });
          result = { ok: false, code: NEEDS_RELOAD_CODE, message: NEEDS_RELOAD_MESSAGE, retryable: false, correlationId };
          return;
        }
        const members = await lobbiesRepo.listMembersWithUser(lobby.id);
        const alreadyMember = members.some((member) => member.user_id === userId);
        if (!alreadyMember && await wasKicked(lobby.id, userId)) {
          refuseKicked();
          return;
        }
        const capacity = maxMembersForFriendlyGameMode(
          normalizeFriendlyGameMode(lobby.game_mode),
          lobby.room_game,
        );
        // Guest rooms: check the membership AND the mode the room would normalize
        // into after this join (an already-present guest rejoining is exempt).
        if (!alreadyMember && socket.data.user.is_guest === true && !config.GUEST_LOBBIES_PROVISIONING_ENABLED) {
          // Drain: no new guest memberships either; a guest already in the room may rejoin.
          socket.emit('error', { code: 'CAPABILITY_REQUIRED', message: 'Guest rooms are closed right now', meta: { inviteCode: normalizedCode } });
          result = { ok: false, code: 'CAPABILITY_REQUIRED', message: 'Guest rooms are closed right now', retryable: false, correlationId };
          return;
        }
        if (!alreadyMember) {
          const nextMembers = [...members, { user_id: userId, is_guest: socket.data.user.is_guest === true }];
          const nextMode = normalizedModeForMemberCount(normalizeFriendlyGameMode(lobby.game_mode), nextMembers.length);
          const violation = validateGuestLobby(nextMembers, nextMode, lobby.room_game);
          if (violation) {
            logger.warn({ lobbyId: lobby.id, userId, code: violation.code }, 'Lobby join refused by guest rules');
            socket.emit('error', { code: violation.code, message: violation.message, meta: { ...violation.meta, inviteCode: normalizedCode } });
            result = { ok: false, code: violation.code, message: violation.message, retryable: false, correlationId };
            return;
          }
        }
        if (!alreadyMember && members.length >= capacity) {
          logger.warn({ lobbyId: lobby.id }, 'Lobby already full');
          socket.emit('error', { code: 'LOBBY_FULL', message: 'Lobby is already full', meta: { inviteCode: normalizedCode } });
          result = {
            ok: false,
            code: 'LOBBY_FULL',
            message: 'Lobby is already full',
            retryable: false,
            correlationId,
          };
          return;
        }

        if (!alreadyMember) {
          await lobbiesRepo.addMember(lobby.id, userId, false);
          await syncFriendlyLobbyModeForMemberCountLocked(lobby.id, {
            clearReadyOnPartyTransition: members.length <= 2,
          });
        }
        await attachUserSocketsToLobby(io, userId, lobby.id);

        recordRoomLifecycle('member_joined', lobby, { userId, correlationId, reason: alreadyMember ? 'existing_member_rejoined' : 'invite_accepted' });
        logger.debug(
          { lobbyId: lobby.id, userId, alreadyMember, correlationId },
          alreadyMember ? 'Lobby rejoined as existing member' : 'Lobby joined by code'
        );
        await emitLobbyState(io, lobby.id, { correlationId, operation: 'lobby:join_by_code' });
        result = {
          ok: true,
          lobbyId: lobby.id,
          inviteCode: normalizedCode,
          alreadyMember,
          correlationId,
        };
      } finally {
        await releaseLock(lobbyLockKey, lobbyLock.token);
      }
    },
    {
      code: 'TRANSITION_IN_PROGRESS',
      message: 'Lobby state transition is in progress. Please retry.',
      operation: 'lobby:join_by_code',
      waitMs: JOIN_BY_CODE_LOCK_WAIT_MS,
    }
  );
  if (!completed) {
    const snapshot = await userSessionGuardService.resolveState(userId);
    return {
      ok: false,
      code: 'TRANSITION_IN_PROGRESS',
      message: 'Lobby state transition is in progress. Please retry.',
      retryable: true,
      correlationId,
      stateSnapshot: snapshot,
    };
  }

  await userSessionGuardService.emitState(io, userId);
  const final: LobbyJoinByCodeResult = (result as LobbyJoinByCodeResult | null) ?? {
    ok: false,
    code: 'LOBBY_JOIN_ERROR',
    message: 'Failed to join lobby',
    retryable: true,
    correlationId,
  };
  // Why the room could not be used, looked up after every lock is released and bounded: a slow lookup never holds a
  // lobby or delays the refusal past a short deadline.
  if (!final.ok && ROOM_INFO_CODES.has(final.code)) {
    const room = await describeInviteRoomBounded(normalizedCode, socket.data.games);
    if (final.code === 'LOBBY_NOT_FOUND') {
      const code = room.roomState === 'in_progress' ? 'LOBBY_GAME_STARTED'
        : room.roomState === 'ended' ? 'LOBBY_ENDED' : 'LOBBY_NOT_FOUND';
      const message = code === 'LOBBY_GAME_STARTED' ? 'This game has already started. Try again when it ends.'
        : code === 'LOBBY_ENDED' ? 'This room has ended. Ask your friend for a new invite.'
          : 'This room could not be found. Check the code or ask your friend for a new invite.';
      // Emit only after classification, outside locks: events and acknowledgement must agree.
      socket.emit('error', { code, message, meta: { inviteCode: normalizedCode, roomState: room.roomState } });
      userSessionGuardService.emitBlocked(socket, { reason: code, message, stateSnapshot: final.stateSnapshot! });
      recordRoomLifecycle('join_refused', { id: '', invite_code: normalizedCode }, {
        code, roomState: room.roomState, userId, correlationId,
      });
      return { ...final, code, message, room };
    }
    recordRoomLifecycle('join_refused', { id: '', invite_code: normalizedCode }, {
      code: final.code, roomState: room.roomState, userId, correlationId,
    });
    return { ...final, room };
  }
  return final;
}

/**
 * The socket's room, re-bound when the binding is missing: a page that is still re-joining its room (coming back
 * from a duel for a rematch) or a reconnect can press Ready/Start before the join lands. Only the one waiting room
 * the user is a member of qualifies, so nothing is joined that the user did not already belong to.
 */
async function boundLobbyId(socket: QuizballSocket, override?: string): Promise<string | undefined> {
  const id = resolveLobbyId(socket, override);
  if (id) return id;
  const open = await lobbiesRepo.findWaitingLobbyForUser(socket.data.user.id);
  if (!open || !declares(socket.data, open.game_mode === 'room_game' ? open.room_game : null) || !declaresRoomOptions(socket.data, open)) return undefined;
  socket.data.lobbyId = open.id;
  await socket.join(`lobby:${open.id}`);
  logger.info({ lobbyId: open.id, userId: socket.data.user.id }, 'Lobby binding recovered for a room command');
  return open.id;
}

/** Whether the room is (still) on the game a Ready or Start was pressed on. Mirrors lobbiesRepo.readyMemberOnGame. */
function onSeenGame(lobby: { mode: string; game_mode: string | null; duel_game?: string | null; room_game?: string | null; room_options?: unknown }, seen: LobbySeenGame): boolean {
  const gameMode = lobby.game_mode ?? (lobby.mode === 'ranked' ? 'ranked_sim' : 'friendly_possession');
  if (gameMode !== seen.gameMode) return false;
  // Clients that send the options they showed (older ones do not) are held to them too: the options the room shows
  // (an Auction room shows none while Auction 2.0 is off, whatever is stored).
  const shown = gameMode === 'auction' && !config.AUCTION_V2_ENABLED ? null : lobby.room_options;
  if (seen.roomOptions !== undefined && roomOptionsKey(shown) !== seen.roomOptions) return false;
  if (gameMode === 'duel') return (lobby.duel_game ?? null) === (seen.duelGame ?? null);
  if (gameMode === 'room_game') return !seen.roomGame || !lobby.room_game || lobby.room_game === seen.roomGame;
  return true;
}

/**
 * A tab that cannot draw the room's current game is an old page still bound to it (from before a switch): it is shown
 * an older game, so none of its room controls are taken.
 */
function refusedOldTab(socket: QuizballSocket, lobby: { game_mode: string | null; room_game?: string | null; room_options?: unknown }): boolean {
  if (declares(socket.data, lobby.game_mode === 'room_game' ? lobby.room_game ?? null : null) && declaresRoomOptions(socket.data, lobby)) return false;
  socket.emit('error', { code: NEEDS_RELOAD_CODE, message: NEEDS_RELOAD_MESSAGE });
  return true;
}

/** The sender acted on a game the room has left: nothing is done, and everyone's screen is brought up to date. */
async function refuseStaleGame(io: QuizballServer, socket: QuizballSocket, lobbyId: string): Promise<void> {
  socket.emit('error', { code: 'LOBBY_SETTINGS_CHANGED', message: 'The game was changed. Check it and try again.' });
  await emitLobbyState(io, lobbyId);
}

export async function setReady(io: QuizballServer, socket: QuizballSocket, ready: boolean, seen?: LobbySeenGame, locale?: string): Promise<void> {
  const readySeq = (socket.data.lobbyReadySeq ?? 0) + 1;
  socket.data.lobbyReadySeq = readySeq;
  const lobbyId = await boundLobbyId(socket);
  if (!lobbyId) return;

  const lobby = await lobbiesRepo.getById(lobbyId);
  if (!lobby) {
    logger.warn({ lobbyId }, 'Lobby ready update ignored: lobby not found');
    return;
  }
  if (refusedOldTab(socket, lobby)) return;

  const lockKey = `lock:lobby:${lobbyId}`;
  let updated = false;
  // Every Ready, with or without the game it was pressed on (older pages send none): a Ready is never written for a
  // game the tab cannot draw, even when the room switched while this one waited.
  if (ready) {
    // Check and write under the room's lock, which a settings change holds from its own readiness count to its
    // "everyone un-ready": the Ready lands wholly before the change (and may be what refuses it) or wholly after
    // (and is judged by the new game). No database row locks: the start and finish paths take the room's rows in
    // opposite orders, and a locking Ready would deadlock with one of them.
    const guard = await acquireLobbyLockWithRetry(lobbyId, 3000, SETTINGS_LOCK_WAIT_MS);
    // Without the lock the check and the write are best effort (accepted for current pages). A page that cannot draw
    // every game could be readied for one it cannot show if a switch lands in between: it retries instead.
    // A Ready that names the board it saw (Codenames) is judged only under the lock: a board switch cannot slip between.
    if (!guard.acquired && (!GATED_LOBBY_GAMES.every((game) => declares(socket.data, game)) || seen?.roomOptions !== undefined)) {
      socket.emit('error', { code: 'LOBBY_SETTINGS_LOCKED', message: 'Lobby settings update is busy. Please retry.' });
      return;
    }
    if (!guard.acquired) logger.warn({ lobbyId, userId: socket.data.user.id }, 'Lobby ready: room lock not acquired, checking the game without it');
    let stale = false;
    let incapable = false;
    let superseded = false;
    try {
      // While this waited for the lock the player may have un-readied (written at once): the later command stands.
      superseded = socket.data.lobbyReadySeq !== readySeq;
      if (!superseded) {
        const current = await lobbiesRepo.getById(lobbyId);
        // Only a waiting room has a game to agree on; anything else is handled as before.
        stale = current?.status === 'waiting' && seen !== undefined && !onSeenGame(current, seen);
        incapable = !!current && (!declares(socket.data, current.game_mode === 'room_game' ? current.room_game ?? null : null) || !declaresRoomOptions(socket.data, current));
        // Looked at again after the read: an Un-ready sent meanwhile has been written by now.
        superseded = socket.data.lobbyReadySeq !== readySeq;
        if (!stale && !incapable && !superseded) updated = await lobbiesRepo.updateMemberReady(lobbyId, socket.data.user.id, true, locale ?? null);
      }
    } finally {
      if (guard.acquired && guard.token) await releaseLock(lockKey, guard.token);
    }
    if (superseded) {
      logger.debug({ lobbyId, userId: socket.data.user.id }, 'Lobby ready dropped: a later ready command from the same player already ran');
      return;
    }
    if (incapable) {
      socket.emit('error', { code: NEEDS_RELOAD_CODE, message: NEEDS_RELOAD_MESSAGE });
      return;
    }
    if (stale) {
      logger.info({ lobbyId, userId: socket.data.user.id, seen }, 'Lobby ready refused: pressed on a game the room has left');
      await refuseStaleGame(io, socket, lobbyId);
      return;
    }
  } else {
    updated = await lobbiesRepo.updateMemberReady(lobbyId, socket.data.user.id, ready, locale ?? null);
  }
  if (!updated) {
    logger.warn(
      { lobbyId, userId: socket.data.user.id },
      'Lobby ready update ignored: member not found'
    );
    return;
  }
  logger.debug(
    { lobbyId, userId: socket.data.user.id, ready },
    'Lobby member ready state updated'
  );
  await emitLobbyState(io, lobbyId);

  const lock = await acquireLock(lockKey, 3000);
  if (!lock.acquired || !lock.token) {
    logger.debug({ lobbyId }, 'Lobby ready check skipped: lock not acquired');
    return;
  }

  let shouldStartDraft = false;
  try {
    // Fresh read under the lock: a settings change may have moved the mode
    // (or the lobby may have started) since the pre-lock read above.
    const lockedLobby = await lobbiesRepo.getById(lobbyId);
    if (!lockedLobby || lockedLobby.status !== 'waiting') {
      logger.debug({ lobbyId, status: lockedLobby?.status ?? 'missing' }, 'Lobby ready check skipped: lobby not waiting');
      return;
    }
    const readyCount = await lobbiesRepo.countReadyMembers(lobbyId);
    const memberCount = await lobbiesRepo.countMembers(lobbyId);

    if (lockedLobby.mode === 'friendly') {
      const friendlyMode = normalizeFriendlyGameMode(lockedLobby.game_mode);
      const allReady = memberCount > 0 && readyCount === memberCount;

      if (allReady && isValidFriendlyStartShape(friendlyMode, memberCount, lockedLobby.room_game)) {
        logger.debug({ lobbyId, gameMode: friendlyMode }, 'Lobby ready -> waiting for host start (friendly)');
        return;
      }
      if (friendlyMode !== 'ranked_sim') {
        return;
      }
    }

    if (memberCount === 2 && readyCount === 2) {
      const readyMembers = await lobbiesRepo.listMembersWithUser(lobbyId);
      const readyViolation = validateGuestLobby(readyMembers, normalizeFriendlyGameMode(lockedLobby.game_mode), lockedLobby.room_game);
      if (readyViolation) {
        socket.emit('error', { code: readyViolation.code, message: readyViolation.message, meta: readyViolation.meta });
        return;
      }
      const acquiredGuard = await tryAcquireDraftStartGuard(lobbyId);
      if (!acquiredGuard) {
        logger.debug({ lobbyId }, 'Draft already starting, skipping duplicate');
        return;
      }

      shouldStartDraft = true;
    }
  } finally {
    await releaseLock(lockKey, lock.token);
  }

  if (shouldStartDraft) {
    try {
      logger.info({ lobbyId }, 'Lobby ready -> starting draft');
      await startDraft(io, lobbyId, { expectWaiting: true, expectBothReady: true });
    } finally {
      await releaseDraftStartGuard(lobbyId);
    }
  }
}

export async function updateSettings(
  io: QuizballServer,
  socket: QuizballSocket,
  payload: {
    lobbyId?: string;
    gameMode: LobbyGameMode;
    duelGame?: DuelGameId | null;
    roomGame?: RoomGameId | null;
    friendlyRandom?: boolean;
    friendlyCategoryAId?: string | null;
    friendlyCategoryBId?: string | null;
    isPublic?: boolean;
  }
): Promise<void> {
  const lobbyId = resolveLobbyId(socket, payload.lobbyId);
  if (!lobbyId) {
    socket.emit('error', { code: 'NOT_IN_LOBBY', message: 'You are not in a lobby' });
    return;
  }

  const lobby = await lobbiesRepo.getById(lobbyId);
  if (!lobby) {
    socket.emit('error', { code: 'LOBBY_NOT_FOUND', message: 'Lobby not found' });
    return;
  }

  if (socket.data.user.id !== lobby.host_user_id) {
    socket.emit('error', { code: 'NOT_HOST', message: 'Only the host can update settings' });
    return;
  }

  if (lobby.status !== 'waiting') {
    socket.emit('error', { code: 'LOBBY_NOT_WAITING', message: 'Lobby settings are locked' });
    return;
  }
  if (refusedOldTab(socket, lobby)) return;

  // A gated game (client-games.ts) only for a room whose every online member has a tab that can draw it. The
  // cross-replica socket lookup can take seconds, so it runs before the room lock; under the lock the member list it
  // checked must still be the room's (a join in between refuses the switch).
  let checkedMembers: string | null = null;
  if (payload.gameMode === 'room_game' && isGated(payload.roomGame) && payload.roomGame !== lobby.room_game) {
    const memberIds = (await lobbiesRepo.listMembersWithUser(lobbyId)).map((member) => member.user_id).sort();
    // A game whose every match needs a newer tab (a zone match: zone_match@2) asks for that too.
    const token = roomOptionsToken({ room_game: payload.roomGame, room_options: null }) ?? undefined;
    if (!declares(socket.data, payload.roomGame) || (token && !(socket.data.games ?? []).includes(token))
      || !(await membersCanDraw(io, memberIds, payload.roomGame, token))) {
      socket.emit('error', { code: 'ROOM_GAME_UNAVAILABLE', message: MEMBERS_NEED_RELOAD_MESSAGE });
      return;
    }
    checkedMembers = memberIds.join(',');
  }

  const lockKey = `lock:lobby:${lobbyId}`;
  const lock = await acquireLobbyLockWithRetry(lobbyId, 3000, SETTINGS_LOCK_WAIT_MS);
  if (!lock.acquired || !lock.token) {
    logger.warn(
      { lobbyId, userId: socket.data.user.id, socketId: socket.id },
      'Lobby settings update skipped: lock not acquired'
    );
    socket.emit('error', {
      code: 'LOBBY_SETTINGS_LOCKED',
      message: 'Lobby settings update is busy. Please retry.',
    });
    return;
  }

  try {
    // The pre-lock read is stale by definition (host transfer, start, close can
    // land in between): validate ownership and status again on a fresh row.
    const lockedLobby = await lobbiesRepo.getById(lobbyId);
    if (!lockedLobby) {
      socket.emit('error', { code: 'LOBBY_NOT_FOUND', message: 'Lobby not found' });
      return;
    }
    if (socket.data.user.id !== lockedLobby.host_user_id) {
      socket.emit('error', { code: 'NOT_HOST', message: 'Only the host can update settings' });
      return;
    }
    if (lockedLobby.status !== 'waiting') {
      socket.emit('error', { code: 'LOBBY_NOT_WAITING', message: 'Lobby settings are locked' });
      return;
    }
    // Another tab of the host may have switched the room to a game this tab cannot draw while it waited.
    if (refusedOldTab(socket, lockedLobby)) return;
    const lobby = lockedLobby;
    const lockedMembers = await lobbiesRepo.listMembersWithUser(lobbyId);
    const memberCount = lockedMembers.length;
    const readyCount = await lobbiesRepo.countReadyMembers(lobbyId);
    if (memberCount > 0 && readyCount === memberCount) {
      socket.emit('error', { code: 'LOBBY_READY_LOCKED', message: 'Cannot edit settings after both players are ready' });
      return;
    }

    const currentSettings: {
      gameMode: LobbyGameMode;
      duelGame: DuelGameId | null;
      roomGame: RoomGameId | null;
      friendlyRandom: boolean;
      friendlyCategoryAId: string | null;
      friendlyCategoryBId: string | null;
    } = {
      gameMode: lobby.game_mode ?? (lobby.mode === 'ranked' ? 'ranked_sim' : 'friendly_possession'),
      duelGame: lobby.game_mode === 'duel' ? lobby.duel_game ?? null : null,
      roomGame: lobby.game_mode === 'room_game' ? lobby.room_game ?? null : null,
      friendlyRandom: lobby.friendly_random ?? true,
      friendlyCategoryAId: lobby.friendly_category_a_id ?? null,
      friendlyCategoryBId: lobby.friendly_category_b_id ?? null,
    };

    const nextGameMode = payload.gameMode ?? currentSettings.gameMode;
    const nextSettings = {
      ...currentSettings,
      gameMode: nextGameMode,
      // A duel keeps its game unless the host names another one; any other mode has none.
      duelGame: nextGameMode === 'duel'
        ? payload.duelGame ?? currentSettings.duelGame
        : null,
      roomGame: nextGameMode === 'room_game'
        ? payload.roomGame ?? currentSettings.roomGame
        : null,
      friendlyRandom:
        payload.friendlyRandom !== undefined
          ? payload.friendlyRandom
          : currentSettings.friendlyRandom,
      friendlyCategoryAId:
        payload.friendlyCategoryAId !== undefined
          ? payload.friendlyCategoryAId
          : currentSettings.friendlyCategoryAId,
      friendlyCategoryBId:
        payload.friendlyCategoryBId !== undefined
          ? payload.friendlyCategoryBId
          : currentSettings.friendlyCategoryBId,
    };

    // Capacity is judged on the mode the host ACTUALLY asked for, before the
    // party-quiz coercion below — otherwise "possession with 3 members" would be
    // silently reinterpreted as party quiz instead of reported. Leaving a mode
    // that never promotes (auction) while it holds more members than the target
    // allows would strand members, so reject rather than kick anyone.
    if (nextSettings.gameMode === 'duel' && !isDuelGame(nextSettings.duelGame)) {
      socket.emit('error', { code: 'INVALID_SETTINGS', message: 'A duel room needs its game' });
      return;
    }
    if (nextSettings.gameMode === 'room_game' && !isRoomGame(nextSettings.roomGame)) {
      socket.emit('error', { code: 'INVALID_SETTINGS', message: 'A room-game room needs its game' });
      return;
    }
    const unavailable = lobbyModeUnavailable(nextSettings.gameMode, nextSettings.gameMode === 'room_game' ? nextSettings.roomGame : nextSettings.duelGame);
    if (unavailable) {
      socket.emit('error', { code: unavailable.code, message: unavailable.message });
      return;
    }
    // The gated-game check above ran outside the lock: it holds only for the same members (and the same target game).
    if (nextSettings.gameMode === 'room_game' && nextSettings.roomGame !== currentSettings.roomGame && isGated(nextSettings.roomGame)) {
      const members = (await lobbiesRepo.listMembersWithUser(lobbyId)).map((member) => member.user_id).sort().join(',');
      if (checkedMembers === null || checkedMembers !== members || payload.roomGame !== nextSettings.roomGame) {
        socket.emit('error', { code: 'ROOM_GAME_UNAVAILABLE', message: MEMBERS_NEED_RELOAD_MESSAGE });
        return;
      }
    }
    const nextModeCaps = LOBBY_MODES[nextSettings.gameMode];
    const requestedCapacity = playableMembersForFriendlyGameMode(nextSettings.gameMode, nextSettings.roomGame);
    if (!nextModeCaps.promotesToPartyQuiz && memberCount > requestedCapacity) {
      socket.emit('error', {
        code: 'LOBBY_MODE_CAPACITY',
        message: requestedCapacity === 2
          ? 'This mode supports exactly two players.'
          : `This mode supports up to ${requestedCapacity} players. Remove a player before switching.`,
        meta: { memberCount, maxMembers: requestedCapacity, gameMode: nextSettings.gameMode },
      });
      return;
    }
    if (
      lobby.mode === 'friendly' &&
      !LOBBY_MODES[normalizeFriendlyGameMode(currentSettings.gameMode)].promotesToPartyQuiz &&
      nextSettings.gameMode !== currentSettings.gameMode &&
      memberCount > requestedCapacity
    ) {
      socket.emit('error', {
        code: 'LOBBY_MODE_CAPACITY',
        message: `This mode supports up to ${requestedCapacity} players. Remove a player before switching.`,
        meta: { memberCount, maxMembers: requestedCapacity, gameMode: nextSettings.gameMode },
      });
      return;
    }

    if (lobby.mode === 'friendly') {
      // A >2-member lobby is party quiz UNLESS the host explicitly picked
      // a mode that never promotes (auction seats 3 by design).
      if (memberCount > 2 && nextModeCaps.promotesToPartyQuiz) {
        nextSettings.gameMode = 'friendly_party_quiz';
        nextSettings.duelGame = null;
        nextSettings.roomGame = null;
      }
    }

    // Guest rooms: the FINAL normalized mode must stay playable for guests.
    const guestViolation = validateGuestLobby(lockedMembers, nextSettings.gameMode, nextSettings.roomGame);
    if (guestViolation) {
      socket.emit('error', { code: guestViolation.code, message: guestViolation.message, meta: guestViolation.meta });
      return;
    }
    if (!LOBBY_MODES[nextSettings.gameMode].needsCategories) {
      // Auction, grid, ranked sim and duels bring their own content: no lobby categories.
      nextSettings.friendlyRandom = true;
      nextSettings.friendlyCategoryAId = null;
      nextSettings.friendlyCategoryBId = null;
    } else if (nextSettings.friendlyRandom) {
      nextSettings.friendlyCategoryAId = null;
      nextSettings.friendlyCategoryBId = null;
    } else {
      if (!nextSettings.friendlyCategoryAId) {
        socket.emit('error', {
          code: 'INVALID_SETTINGS',
          message: 'A category is required when random is disabled',
        });
        return;
      }
      // Optional second-half preset. It only survives alongside a first-half
      // pick and must differ from it; clearing/changing A to match B drops B
      // rather than starting a half against itself.
      if (nextSettings.friendlyCategoryBId === nextSettings.friendlyCategoryAId) {
        nextSettings.friendlyCategoryBId = null;
      }
    }

    const normalizedVisibility = payload.isPublic ?? lobby.is_public;
    const settingsUnchanged =
      nextSettings.gameMode === currentSettings.gameMode &&
      nextSettings.duelGame === currentSettings.duelGame &&
      nextSettings.roomGame === currentSettings.roomGame &&
      nextSettings.friendlyRandom === currentSettings.friendlyRandom &&
      nextSettings.friendlyCategoryAId === currentSettings.friendlyCategoryAId &&
      nextSettings.friendlyCategoryBId === currentSettings.friendlyCategoryBId &&
      normalizedVisibility === lobby.is_public;
    if (settingsUnchanged) {
      logger.debug({ lobbyId, userId: socket.data.user.id }, 'Lobby settings update no-op');
      return;
    }

    await lobbiesRepo.updateLobbySettings(lobbyId, {
      gameMode: nextSettings.gameMode,
      duelGame: nextSettings.duelGame,
      roomGame: nextSettings.roomGame,
      friendlyRandom: nextSettings.friendlyRandom,
      friendlyCategoryAId: nextSettings.friendlyCategoryAId,
      friendlyCategoryBId: nextSettings.friendlyCategoryBId,
    });

    // Entering auction opens a third seat and changes the game entirely — clear
    // ready states so nobody is dragged into a mode (or duel game) they never agreed to.
    if (
      nextSettings.gameMode !== currentSettings.gameMode
      || nextSettings.duelGame !== currentSettings.duelGame
      || nextSettings.roomGame !== currentSettings.roomGame
    ) {
      await lobbiesRepo.setAllReady(lobbyId, false);
    }

    if (payload.isPublic !== undefined) {
      // The public list showed the old code to everyone: going private, the room takes a new one.
      const goesPrivate = lobby.is_public && !payload.isPublic && lobby.invite_code !== null;
      await lobbiesRepo.setVisibility(lobbyId, payload.isPublic, goesPrivate ? generateInviteCode(6) : null);
    }

    logger.debug(
      {
        lobbyId,
        socketId: socket.id,
        gameMode: nextSettings.gameMode,
        duelGame: nextSettings.duelGame,
        friendlyRandom: nextSettings.friendlyRandom,
        friendlyCategoryAId: nextSettings.friendlyCategoryAId,
        friendlyCategoryBId: nextSettings.friendlyCategoryBId,
        isPublic: payload.isPublic ?? lobby.is_public,
        userId: socket.data.user.id,
      },
      'Lobby settings updated'
    );
    await emitLobbyState(io, lobbyId);
  } finally {
    await releaseLock(lockKey, lock.token);
  }
}

// Start limits are checked before a match is created. The roster and settings are still valid.
function reportStartLimit(socket: QuizballSocket, error: unknown): boolean {
  if (!(error instanceof Error) || !('code' in error) || error.code !== 'rate_limited') return false;
  socket.emit('error', { code: 'RATE_LIMITED', message: 'Please wait before starting another match.' });
  return true;
}

export async function startFriendlyMatch(
  io: QuizballServer,
  socket: QuizballSocket,
  lobbyIdOverride?: string,
  seen?: LobbySeenGame,
  locale?: AuctionContentLocale
): Promise<void> {
  const lobbyId = await boundLobbyId(socket, lobbyIdOverride);
  if (!lobbyId) {
    socket.emit('error', { code: 'NOT_IN_LOBBY', message: 'You are not in a lobby' });
    return;
  }

  const lobby = await lobbiesRepo.getById(lobbyId);
  if (!lobby) {
    socket.emit('error', { code: 'LOBBY_NOT_FOUND', message: 'Lobby not found' });
    return;
  }

  if (socket.data.user.id !== lobby.host_user_id) {
    socket.emit('error', { code: 'NOT_HOST', message: 'Only the host can start the match' });
    return;
  }
  if (refusedOldTab(socket, lobby)) return;

  if (lobby.status !== 'waiting') {
    socket.emit('error', { code: 'LOBBY_NOT_WAITING', message: 'Lobby is not ready to start' });
    return;
  }

  // Ahead of the mode and readiness checks: a host whose screen is behind is told so and sent the room's state,
  // instead of "not everyone is ready" for a game they are not looking at.
  if (seen && !onSeenGame(lobby, seen)) {
    logger.info({ lobbyId, userId: socket.data.user.id, seen }, 'Friendly match start refused: pressed on a game the room has left');
    await refuseStaleGame(io, socket, lobbyId);
    return;
  }

  const friendlyMode = normalizeFriendlyGameMode(lobby.game_mode);
  if (LOBBY_MODES[friendlyMode].hostStart === null) {
    socket.emit('error', { code: 'INVALID_SETTINGS', message: 'Host start is not available for ranked sim mode' });
    return;
  }

  const memberCount = await lobbiesRepo.countMembers(lobbyId);
  const readyCount = await lobbiesRepo.countReadyMembers(lobbyId);
  const allReady = memberCount > 0 && readyCount === memberCount;
  const isValidFriendlyStart = isValidFriendlyStartShape(friendlyMode, memberCount, lobby.room_game);

  if (!isValidFriendlyStart || !allReady) {
    // A game change un-readies everyone: when that is why the count fell short, say so (the room was read before
    // the counts, and may have changed in between).
    if (seen) {
      const changedLobby = await lobbiesRepo.getById(lobbyId);
      if (changedLobby && !onSeenGame(changedLobby, seen)) {
        await refuseStaleGame(io, socket, lobbyId);
        return;
      }
    }
    socket.emit('error', { code: 'LOBBY_NOT_READY', message: 'All lobby players must be ready' });
    return;
  }

  const lockKey = `lock:lobby:${lobbyId}`;
  // `lobby:state` announcing that both members are ready can reach the host
  // just before the other ready handler releases this same lock. A one-shot
  // acquire turned that normal race into MATCH_START_LOCKED at load. At 2k,
  // admission-queue wait can keep the ready check alive beyond the generic
  // 1.2s lobby retry budget, so match start gets a bounded command-specific
  // wait rather than requiring a human to press Start again.
  const lock = await acquireLobbyLockWithRetry(lobbyId, 3000, MATCH_START_LOCK_WAIT_MS);
  if (!lock.acquired || !lock.token) {
    logger.warn({ lobbyId }, 'Friendly match start skipped: lock not acquired');
    socket.emit('error', {
      code: 'MATCH_START_LOCKED',
      message: 'Match start is busy. Please retry.',
    });
    return;
  }

  // A start can outlast the lease (content load, match creation): renewed, so a host transfer or a settings change
  // cannot slip in and leave the match on the previous host's packs or options.
  const heartbeat = startLockHeartbeat(lockKey, lock.token, 3000);
  try {
    // The bounded lock wait can outlive the snapshot above. Revalidate every
    // start precondition while holding the lock so a concurrent leave,
    // unready, settings edit, host transfer, or completed start cannot create
    // a match from stale state.
    const currentLobby = await lobbiesRepo.getById(lobbyId);
    if (!currentLobby) {
      socket.emit('error', { code: 'LOBBY_NOT_FOUND', message: 'Lobby not found' });
      return;
    }
    if (socket.data.user.id !== currentLobby.host_user_id) {
      socket.emit('error', { code: 'NOT_HOST', message: 'Only the host can start the match' });
      return;
    }
    if (currentLobby.status !== 'waiting') {
      socket.emit('error', { code: 'LOBBY_NOT_WAITING', message: 'Lobby is not ready to start' });
      return;
    }
    // Under the lock a settings change holds too: the host starts the game their screen showed, or nothing.
    if (seen && !onSeenGame(currentLobby, seen)) {
      logger.info({ lobbyId, userId: socket.data.user.id, seen }, 'Friendly match start refused: pressed on a game the room has left');
      await refuseStaleGame(io, socket, lobbyId);
      return;
    }
    const currentFriendlyMode = normalizeFriendlyGameMode(currentLobby.game_mode);
    if (LOBBY_MODES[currentFriendlyMode].hostStart === null) {
      socket.emit('error', { code: 'INVALID_SETTINGS', message: 'Host start is not available for ranked sim mode' });
      return;
    }
    const currentMembers = await lobbiesRepo.listMembersWithUser(lobbyId);
    const currentMemberCount = currentMembers.length;
    const currentReadyCount = await lobbiesRepo.countReadyMembers(lobbyId);
    const currentAllReady = currentMemberCount > 0 && currentReadyCount === currentMemberCount;
    const currentValidStart = isValidFriendlyStartShape(currentFriendlyMode, currentMemberCount, currentLobby.room_game);
    if (!currentValidStart || !currentAllReady) {
      socket.emit('error', { code: 'LOBBY_NOT_READY', message: 'All lobby players must be ready' });
      return;
    }
    const startViolation = validateGuestLobby(currentMembers, currentFriendlyMode, currentLobby.room_game);
    if (startViolation) {
      socket.emit('error', { code: startViolation.code, message: startViolation.message, meta: startViolation.meta });
      return;
    }

    // Auction runs on the auction state store, not the `matches` engine — it
    // needs no categories and creates no match row here.
    if (currentFriendlyMode === 'auction') {
      const unavailable = lobbyModeUnavailable('auction');
      if (unavailable) {
        socket.emit('error', unavailable);
        return;
      }
      await startAuctionMatchFromLobby(io, socket, {
        lobbyId,
        lobbyLockToken: lock.token,
        hostUserId: currentLobby.host_user_id,
        locale: await auctionContentService.playableContentLocale(locale ?? 'en').catch((): AuctionContentLocale => 'en'),
        roomOptions: currentLobby.room_options ?? null,
      });
      return;
    }
    if (currentFriendlyMode === 'football_grid') {
      try {
        await startFootballGridMatchFromLobby(io, socket, {
          lobbyId,
          isPublic: currentLobby.is_public,
          inviteCode: currentLobby.invite_code,
          roomOptions: currentLobby.room_options ?? null,
        });
      } catch (error) {
        logger.warn({ lobbyId, error }, 'Failed to create Football Grid lobby match');
        await lobbiesRepo.setAllReady(lobbyId, false);
        await emitLobbyState(io, lobbyId);
        socket.emit('error', { code: 'MATCH_CREATE_FAILED', message: 'Unable to start Football Tic Tac Toe' });
      }
      return;
    }
    // A friend duel runs on duel_matches: the duel runtime locks the roster, flips the room
    // active and announces duel:found. The game is the locked row's, never the client's.
    if (currentFriendlyMode === 'duel') {
      const duelGame = currentLobby.duel_game;
      const unavailable = lobbyModeUnavailable('duel', duelGame);
      if (!isDuelGame(duelGame) || unavailable) {
        socket.emit('error', {
          code: 'DUEL_UNAVAILABLE',
          message: unavailable?.message ?? 'This game cannot be played as a friend duel right now',
        });
        return;
      }
      try {
        await startDuelMatchFromLobby(io, socket, { lobbyId, duelGame });
      } catch (error) {
        if (reportStartLimit(socket, error)) return;
        logger.warn({ lobbyId, duelGame, error }, 'Failed to create friend duel');
        await lobbiesRepo.setAllReady(lobbyId, false);
        await emitLobbyState(io, lobbyId);
        socket.emit('error', { code: 'MATCH_CREATE_FAILED', message: 'Unable to start the duel' });
      }
      return;
    }

    // A room game runs on room_matches: the room runtime locks the roster, flips the room active and announces
    // room:found. The game is the locked row's, never the client's.
    if (currentFriendlyMode === 'room_game') {
      const roomGame = currentLobby.room_game;
      const unavailable = lobbyModeUnavailable('room_game', roomGame);
      if (!isRoomGame(roomGame) || unavailable) {
        socket.emit('error', { code: 'ROOM_GAME_UNAVAILABLE', message: unavailable?.message ?? 'This game cannot be played with friends right now' });
        return;
      }
      try {
        await startRoomMatchFromLobby(io, socket, { lobbyId, roomGame, options: currentLobby.room_options ?? null });
      } catch (error) {
        if (reportStartLimit(socket, error)) return;
        logger.warn({ lobbyId, roomGame, error }, 'Failed to create room match');
        await lobbiesRepo.setAllReady(lobbyId, false);
        await emitLobbyState(io, lobbyId);
        socket.emit('error', { code: 'MATCH_CREATE_FAILED', message: 'Unable to start the game' });
      }
      return;
    }

    let categoryAId: string;
    let categoryBId: string | null;

    if (currentLobby.friendly_random) {
      const isPartyQuiz = currentFriendlyMode === 'friendly_party_quiz';
      const minimumQuestions = isPartyQuiz ? PARTY_QUIZ_TOTAL_QUESTIONS : MIN_QUESTIONS_PER_CATEGORY;
      const memberIds = (await lobbiesRepo.listMembersWithUser(lobbyId)).map((member) => member.user_id);
      const categories = await lobbiesService.selectRandomCategories(
        1,
        minimumQuestions,
        isPartyQuiz ? 'mcq' : 'possession',
        memberIds
      );
      if (categories.length < 1) {
        logger.warn(
          { lobbyId, categoryCount: categories.length },
          'Friendly match start failed: insufficient categories'
        );
        await lobbiesRepo.setAllReady(lobbyId, false);
        await emitLobbyState(io, lobbyId);
        socket.emit('error', {
          code: 'INSUFFICIENT_CATEGORIES',
          message: 'Not enough categories with questions to start the game',
        });
        return;
      }
      categoryAId = categories[0].id;
      categoryBId = null;
    } else {
      const categoryA = currentLobby.friendly_category_a_id;
      if (!categoryA) {
        socket.emit('error', {
          code: 'INVALID_SETTINGS',
          message: 'Please select a category for the first half',
        });
        return;
      }

      // Party quiz is a single-category mode — a second-half preset is
      // meaningless there, so only possession carries category B forward.
      const categoryB = currentFriendlyMode === 'friendly_possession'
        && currentLobby.friendly_category_b_id
        && currentLobby.friendly_category_b_id !== categoryA
        ? currentLobby.friendly_category_b_id
        : null;
      const requestedCategoryIds = categoryB ? [categoryA, categoryB] : [categoryA];

      const categories = await categoriesRepo.listByIds(requestedCategoryIds);
      if (categories.length !== requestedCategoryIds.length) {
        socket.emit('error', {
          code: 'INVALID_SETTINGS',
          message: 'Selected category is invalid',
        });
        return;
      }

      // A category that is only for one market can be chosen by a host in that
      // market (friends they invite play it with them); nobody else can pick it.
      // Staff see every category in the picker, so they can start any of them.
      const isStaff = socket.data.user.role === 'admin';
      const [hostMarket] = isStaff ? [null] : await marketsService.forPlayers([currentLobby.host_user_id]);
      if (!isStaff && categories.some((category) => !canOffer(category, [hostMarket ?? null]))) {
        socket.emit('error', {
          code: 'INVALID_SETTINGS',
          message: 'Selected category is not available',
        });
        return;
      }

      // Category B must clear the same question-count bar as A: it plays a full
      // half, so an under-stocked preset would starve second-half dispatch.
      const validCategoryIds = currentFriendlyMode === 'friendly_party_quiz'
        ? await lobbiesRepo.listValidCategoryIds(requestedCategoryIds, PARTY_QUIZ_TOTAL_QUESTIONS)
        : await lobbiesRepo.listValidCategoryIds(
          requestedCategoryIds,
          MIN_QUESTIONS_PER_CATEGORY,
          'possession'
        );
      if (validCategoryIds.length !== requestedCategoryIds.length) {
        socket.emit('error', {
          code: 'INSUFFICIENT_CATEGORIES',
          message: 'Selected category does not have enough questions',
        });
        await lobbiesRepo.setAllReady(lobbyId, false);
        await emitLobbyState(io, lobbyId);
        return;
      }

      categoryAId = categoryA;
      categoryBId = categoryB;
    }

    let result;
    try {
      result = await matchesService.createMatchFromLobby({
        lobbyId,
        mode: currentLobby.mode,
        variant: currentFriendlyMode as MatchVariant,
        hostUserId: currentLobby.host_user_id,
        categoryAId,
        categoryBId,
      });
    } catch (error) {
      logger.warn(
        { lobbyId, error: error instanceof Error ? error.message : error },
        'Failed to create friendly match'
      );
      await lobbiesRepo.setAllReady(lobbyId, false);
      await emitLobbyState(io, lobbyId);
      socket.emit('error', {
        code: 'MATCH_CREATE_FAILED',
        message: 'Unable to start match with the selected categories',
      });
      return;
    }

    await lobbiesRepo.setLobbyStatus(lobbyId, 'active');
    // Non-host members otherwise see no UI change between the host pressing
    // "Start" and the match-start countdown firing — broadcast the status
    // flip so every client can render its "preparing match" state.
    await emitLobbyState(io, lobbyId);
    await warmupRealtimeService.cleanupLobby(lobbyId);

    logger.debug(
      { lobbyId, matchId: result.match.id, mode: currentLobby.mode, categoryAId, categoryBId },
      'Friendly match created'
    );

    await beginMatchForLobby(io, lobbyId, result.match.id);
  } finally {
    heartbeat.stop();
    await releaseLock(lockKey, lock.token);
  }
}

export async function leaveLobby(
  io: QuizballServer,
  socket: QuizballSocket,
  correlationId = 'missing',
  /** The room the player means. A leave that arrives late never takes them out of another one. */
  namedLobbyId?: string
): Promise<LobbyLeaveResult> {
  const userId = socket.data.user.id;
  let result: LobbyLeaveResult | null = null;
  const completed = await userSessionGuardService.runWithUserTransitionLock(
    io,
    socket,
    async () => {
      let lobbyId = socket.data.lobbyId;
      if (!lobbyId || (namedLobbyId && lobbyId !== namedLobbyId)) {
        const existingLobby = await lobbiesRepo.findWaitingLobbyForUser(userId);
        lobbyId = namedLobbyId && existingLobby?.id !== namedLobbyId ? undefined : existingLobby?.id;
        if (lobbyId) {
          logger.info({ lobbyId, userId, correlationId }, 'Lobby leave: resolved waiting lobby from DB');
        }
      }

      if (!lobbyId) {
        logger.info({ userId, correlationId, namedLobbyId }, 'Lobby leave: no waiting lobby to leave');
        result = {
          ok: true,
          lobbyId: null,
          closed: false,
          correlationId,
        };
        return;
      }

      const lobbyLockKey = `lock:lobby:${lobbyId}`;
      const lobbyLock = await acquireLock(lobbyLockKey, 3000);
      if (!lobbyLock.acquired || !lobbyLock.token) {
        logger.warn({ lobbyId, userId, correlationId }, 'Lobby leave skipped: lock not acquired');
        socket.emit('error', {
          code: 'LOBBY_BUSY',
          message: 'Lobby is currently busy. Please try again.',
          meta: { lobbyId },
        });
        result = {
          ok: false,
          code: 'LOBBY_BUSY',
          message: 'Lobby is currently busy. Please try again.',
          retryable: true,
          correlationId,
        };
        return;
      }

      try {
        const lobby = await lobbiesRepo.getById(lobbyId);
        if (!lobby) {
          // The row is gone, but the socket may still carry socket.data.lobbyId.
          // Clear it so later resolveLobbyId-based commands don't keep targeting a
          // deleted lobby until the client reconnects.
          await removeUserFromLobbySockets(io, lobbyId, userId);
          logger.info({ lobbyId, userId, correlationId }, 'Lobby leave: target lobby already gone');
          result = {
            ok: true,
            lobbyId,
            closed: true,
            correlationId,
          };
          return;
        }

        // Match start closes the old lobby. A socket on another replica may
        // retain that lobby binding after RemoteSocket room operations; leaving
        // the already-closed lobby is an idempotent cleanup, not a match leave.
        if (lobby.status === 'closed') {
          await socket.leave(`lobby:${lobbyId}`);
          if (socket.data.lobbyId === lobbyId) socket.data.lobbyId = undefined;
          result = { ok: true, lobbyId, closed: true, correlationId };
          return;
        }

        // A room game keeps its room active while the match runs; a member who is not playing in it (left the match,
        // or was left out at the ready gate) may still leave the room.
        const sittingOut = lobby.status === 'active' && lobby.game_mode === 'room_game'
          && !(await roomService.hasLiveSeat(userId, lobbyId));
        if (lobby.status !== 'waiting' && !sittingOut) {
          socket.emit('error', {
            code: 'LOBBY_ACTIVE',
            message: 'Match already started. Please reconnect to the match.',
          });
          result = {
            ok: false,
            code: 'LOBBY_ACTIVE',
            message: 'Match already started. Please reconnect to the match.',
            retryable: false,
            correlationId,
          };
          return;
        }

        const membersBefore = await lobbiesRepo.listMembersWithUser(lobbyId);
        const wasMember = membersBefore.some((member) => member.user_id === userId);
        if (!wasMember) {
          await removeUserFromLobbySockets(io, lobbyId, userId);
          logger.info({ lobbyId, userId, correlationId }, 'Lobby leave: user already removed');
          result = {
            ok: true,
            lobbyId,
            closed: false,
            correlationId,
          };
          return;
        }

        if (isRankedAiLobby(lobby)) {
          // Ranked-AI: human removal + bot release + teardown ALL inside the
          // per-lobby advisory lock (status-gated). If a draft activated first,
          // this NO-OPS and the human stays — the in-match machinery handles the
          // drop during an active match (Sol P1).
          await releaseRankedAiLobbyMemberSafely(lobbyId, userId);
        } else if (lobby.status === 'waiting' && lobby.mode === 'friendly' && lobby.host_user_id === userId) {
          const canceled = await lobbiesRepo.leaveWaitingHost(lobbyId, userId);
          for (const { id, toUserId } of canceled) {
            const status = { invitationId: id, status: 'canceled' as const, toUserId, lobbyId };
            io.to(`user:${toUserId}`).emit('lobby:challenge_status', status);
            io.to(`user:${userId}`).emit('lobby:challenge_status', status);
          }
        } else {
          await lobbiesRepo.removeMember(lobbyId, userId, 'explicit_leave');
        }

        await removeUserFromLobbySockets(io, lobbyId, userId);
        logger.info({ lobbyId, userId, correlationId }, 'Lobby leave: removed member');

        const closed = await closeLobbyIfEmpty(io, lobbyId, 'explicit_leave');
        if (closed) {
          result = {
            ok: true,
            lobbyId,
            closed: true,
            correlationId,
          };
          return;
        }

        await transferHostIfNeeded(lobbyId, userId);

        await syncFriendlyLobbyModeForMemberCountLocked(lobbyId);

        await emitLobbyState(io, lobbyId, { correlationId, operation: 'lobby:leave' });
        result = {
          ok: true,
          lobbyId,
          closed: false,
          correlationId,
        };
      } finally {
        await releaseLock(lobbyLockKey, lobbyLock.token);
      }
    },
    {
      code: 'TRANSITION_IN_PROGRESS',
      message: 'Lobby state transition is in progress. Please retry.',
      operation: 'lobby:leave',
    }
  );
  if (!completed) {
    const snapshot = await userSessionGuardService.resolveState(userId);
    return {
      ok: false,
      code: 'TRANSITION_IN_PROGRESS',
      message: 'Lobby state transition is in progress. Please retry.',
      retryable: true,
      correlationId,
      stateSnapshot: snapshot,
    };
  }

  await userSessionGuardService.emitState(io, userId);
  return result ?? {
    ok: false,
    code: 'LOBBY_LEAVE_ERROR',
    message: 'Failed to leave lobby',
    retryable: true,
    correlationId,
  };
}
