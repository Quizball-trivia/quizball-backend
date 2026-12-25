import { ErrorCode } from '../../core/errors.js';
import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { lobbiesRepo } from '../../modules/lobbies/lobbies.repo.js';
import { toPublicAuctionMatchState } from '../../modules/auction/auction-match-state.js';
import type { AuctionContentLocale } from '../../modules/auction/index.js';
import { AUCTION_SEAT_COUNT } from '../../modules/auction/auction.constants.js';
import type { QuizballServer, QuizballSocket } from '../socket-server.js';
import type { AuctionStatePayload } from '../socket.types.js';
import { emitLobbyState } from '../lobby-utils.js';
import { warmupRealtimeService } from './warmup-realtime.service.js';
import {
  startAuctionMatchForHumans,
  type AuctionMatchHumanPlayer,
} from './auction-realtime.service.js';
import { toAuctionErrorPayload } from './auction-action-errors.js';
import { activeAuctionMatchIdForUser, anyLegacyAuctionClient, isAuction2Enabled, isUserInLiveAuctionMatchAnyMode } from './auction-mode.js';
import { startAuction2MatchForHumans } from './auction2-realtime.service.js';
import { auction2FriendlyTableOf } from '../../modules/auction/v2/auction2.friendly.js';
import { usableAuctionPacks } from '../../modules/auction/v2/auction2.pack-access.js';
import { AUCTION2_FRIENDLY_MAX_SEATS } from '../../modules/auction/v2/auction2.packs.js';
import { auction2StateStore } from '../../modules/auction/v2/auction2-state.store.js';

export interface StartAuctionMatchFromLobbyInput {
  lobbyId: string;
  lobbyLockToken: string;
  hostUserId: string;
  locale?: AuctionContentLocale;
  /** The room's stored options (`lobbies.room_options`): Auction 2.0's pack and settings. */
  roomOptions?: unknown;
}

/**
 * Start a friendly auction match from a lobby. Mirrors the queue path: the
 * lobby's members take the human seats (host first) and the auction matchmaking
 * bot-backfill fills the rest, so clients receive the same
 * `auction:match_started` / `auction:round_started` stream the queue emits.
 *
 * Friendly: no RP is settled — this path never
 * touches the store or ranked services, exactly like friendly possession. The
 * match is stamped `origin: 'lobby'` so it also awards no Auction Points.
 *
 * MUST be called while holding `lock:lobby:<lobbyId>`; the caller's lock is what
 * makes a double `lobby:start` idempotent.
 */

export async function startAuctionMatchFromLobby(
  io: QuizballServer,
  socket: QuizballSocket,
  input: StartAuctionMatchFromLobbyInput
): Promise<void> {
  const { lobbyId, hostUserId } = input;
  if (!config.AUCTION_ENABLED) {
    socket.emit('error', { code: 'AUCTION_DISABLED', message: 'Auction is temporarily unavailable' });
    return;
  }
  const members = await lobbiesRepo.listMembersWithUser(lobbyId);
  // A leave path can move the host without this lock: the packs dealt must belong to whoever hosts the room now.
  const host = members.find((member) => member.user_id === hostUserId);
  const current = host ? await lobbiesRepo.getById(lobbyId) : null;
  if (!host || current?.host_user_id !== hostUserId || current.status !== 'waiting') {
    socket.emit('error', { code: 'LOBBY_NOT_WAITING', message: 'The room changed; try again' });
    return;
  }
  // Auction 2.0: the room is the table (2 to 10 people, no bots), on the pack and settings its host chose.
  // A member on the store app can only draw the legacy auction: the whole room plays that one.
  const v2 = isAuction2Enabled() && !(await anyLegacyAuctionClient(io, members.map((member) => member.user_id)));
  const minPlayers = v2 ? 2 : 1;
  const maxPlayers = v2 ? AUCTION2_FRIENDLY_MAX_SEATS : AUCTION_SEAT_COUNT;

  if (members.length < minPlayers || members.length > maxPlayers) {
    socket.emit('error', {
      code: 'LOBBY_NOT_READY',
      message: `Auction supports ${minPlayers} to ${maxPlayers} players`,
    });
    return;
  }

  // Host takes seat 1; the rest keep their join order.
  const ordered = [
    ...members.filter((member) => member.user_id === hostUserId),
    ...members.filter((member) => member.user_id !== hostUserId),
  ];

  // A member already seated in a LIVE auction match cannot be seated again —
  // starting would leave them gated on two matches at once. Reject the start
  // (rather than silently dropping them) so the host can act on it.
  const busy = await findMemberInLiveAuctionMatch(ordered.map((member) => member.user_id));
  if (busy) {
    const busyMember = ordered.find((member) => member.user_id === busy.userId);
    logger.warn(
      { lobbyId, userId: busy.userId, matchId: busy.matchId },
      'Auction lobby start rejected: member already in a live auction match'
    );
    socket.emit('error', {
      code: 'MEMBER_BUSY',
      message: `${busyMember?.nickname ?? 'A player'} is already in an auction match`,
      meta: { userId: busy.userId },
    });
    return;
  }

  const humanPlayers: AuctionMatchHumanPlayer[] = ordered.map((member) => ({
    userId: member.user_id,
    displayName: member.nickname ?? 'Player',
    avatarCustomization: member.avatar_customization ?? null,
    ...(member.is_guest ? { isGuest: true } : {}),
  }));

  let matchId: string;
  try {
    if (v2) {
      // Read here, under the lobby lock: the packs of whoever hosts the room at the moment it starts.
      const usablePacks = await usableAuctionPacks(hostUserId, host.is_guest === true);
      // Claimed before dealing, in one write: Un-ready and leave paths don't take the lobby lock, so the room is turned
      // active only if host, table, people and every Ready are still as read.
      if (!(await lobbiesRepo.claimWaitingRoomForStart(lobbyId, hostUserId, members.map((member) => member.user_id), input.roomOptions ?? null))) {
        socket.emit('error', { code: 'LOBBY_NOT_WAITING', message: 'The room changed; try again' });
        await emitLobbyState(io, lobbyId);
        return;
      }
      let started: Awaited<ReturnType<typeof startAuction2MatchForHumans>>;
      try {
        // Announces itself (`auction2:state`, match_started) to every member's sockets.
        started = await startAuction2MatchForHumans(io, {
          humanPlayers,
          locale: input.locale ?? 'en',
          origin: 'lobby',
          sourceLobbyId: lobbyId,
          sourceSocket: socket,
          friendly: { ...auction2FriendlyTableOf(input.roomOptions), hostUserId, usablePacks, lobbyLockToken: input.lobbyLockToken },
        });
      } catch (error) {
        // Saved before it failed (e.g. a timer after the save): the table is live, so the room stays started.
        // A failed lookup is not evidence that no game exists. Keep the claim until the session guard can verify it.
        const live = await liveTableOfLobby(lobbyId, humanPlayers.map((player) => player.userId)).catch((lookupError: unknown) => {
          logger.error({ err: lookupError, lobbyId }, 'Could not verify Auction table after start failure');
          return undefined;
        });
        if (live !== null) {
          logger.error({ err: error, lobbyId, matchId: live }, 'Auction 2.0 start failed with a saved or unverified table; room kept started');
          await emitLobbyState(io, lobbyId);
          return;
        }
        await lobbiesRepo.setLobbyStatus(lobbyId, 'waiting');
        throw error;
      }
      matchId = started.matchId;
      await emitLobbyState(io, lobbyId);
      await warmupRealtimeService.cleanupLobby(lobbyId);
      logger.info({ lobbyId, matchId, humanUserIds: humanPlayers.map((player) => player.userId), pack: started.category?.slug }, 'Friendly auction 2.0 match created from lobby');
      return;
    }
    const saved = await startAuctionMatchForHumans(io, {
      humanPlayers,
      locale: input.locale ?? 'en',
      // Friendly: marks the match so the finish path awards no Auction Points.
      origin: 'lobby',
      sourceLobbyId: lobbyId,
      sourceSocket: socket,
    });
    matchId = saved.matchId;

    // The lobby path has no matchmaking `auction:match_found` step, so clients
    // arrive at the auction screen straight from the lobby. Emit the app-wide
    // `auction:state` so each member's global handler populates the auction
    // store before navigating; their follow-up `auction:rejoin` then re-attaches
    // idempotently and resends state.
    const statePayload: AuctionStatePayload = {
      matchId: saved.matchId,
      state: toPublicAuctionMatchState(saved),
      stateVersion: saved.version,
      serverNow: new Date().toISOString(),
    };
    for (const player of humanPlayers) {
      io.to(`user:${player.userId}`).emit('auction:state', statePayload);
    }
  } catch (error) {
    const payload = toAuctionErrorPayload(error, {
      fallbackCode: ErrorCode.AUCTION_CONTENT_UNAVAILABLE,
      fallbackMessage: 'Unable to start the auction match',
    });
    logger.warn({ error, lobbyId, code: payload.code }, 'Auction lobby start failed');
    await lobbiesRepo.setAllReady(lobbyId, false);
    await emitLobbyState(io, lobbyId);
    for (const player of humanPlayers) {
      io.to(`user:${player.userId}`).emit('auction:error', payload);
    }
    return;
  }

  await lobbiesRepo.setLobbyStatus(lobbyId, 'active');
  await emitLobbyState(io, lobbyId);
  await warmupRealtimeService.cleanupLobby(lobbyId);

  logger.info(
    {
      lobbyId,
      matchId,
      humanUserIds: humanPlayers.map((player) => player.userId),
      botCount: AUCTION_SEAT_COUNT - humanPlayers.length,
    },
    'Friendly auction match created from lobby'
  );
}

/** The live Auction 2.0 table this room started, if one was saved. */
async function liveTableOfLobby(lobbyId: string, userIds: readonly string[]): Promise<string | null> {
  for (const userId of userIds) {
    const matchId = await auction2StateStore.getActiveMatchIdForUser(userId);
    if (!matchId) continue;
    const state = await auction2StateStore.load(matchId);
    if (state && state.sourceLobbyId === lobbyId && state.phase !== 'finished') return matchId;
  }
  return null;
}

/**
 * First member (if any) still genuinely seated in a live auction match. Mirrors
 * the matchmaking liveness rule: a finished match, a bot seat, or a forfeited
 * seat is not live participation.
 */
async function findMemberInLiveAuctionMatch(
  userIds: readonly string[]
): Promise<{ userId: string; matchId: string } | null> {
  for (const userId of userIds) {
    // Either auction mode: a ranked Auction 2.0 match in progress counts too.
    const matchId = await activeAuctionMatchIdForUser(userId);
    if (!matchId) continue;
    if (await isUserInLiveAuctionMatchAnyMode(matchId, userId)) return { userId, matchId };
  }
  return null;
}
