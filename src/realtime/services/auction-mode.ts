import { config } from '../../core/config.js';
import { findAuctionSeatByUserId } from '../../modules/auction/auction-match-state.js';
import { auctionStateStore } from '../../modules/auction/auction-state.store.js';
import { auction2StateStore } from '../../modules/auction/v2/auction2-state.store.js';
import { AUCTION2_SEAT_COUNT } from '../../modules/auction/v2/auction2.constants.js';
import { findAuction2SeatByUserId } from '../../modules/auction/v2/auction2.public.js';
import { AUCTION_SEAT_COUNT } from '../../modules/auction/auction.constants.js';
import type { AuctionPlayer, FormationName } from '../../modules/auction/auction.types.js';
import type { QuizballServer, QuizballSocket } from '../socket-server.js';
import {
  rejoinAuctionMatch,
  startAuctionMatchForHumans,
  type AuctionStartAiMatchOptions,
  type StartAuctionMatchForHumansInput,
} from './auction-realtime.service.js';
import { noMatchWithoutRedis } from './auction-action-errors.js';
import { startAuction2MatchForHumans, syncAuction2Socket } from './auction2-realtime.service.js';

/**
 * The cutover seam between the legacy auction and Auction 2.0.
 *
 * Which mode a NEW match starts in is one flag (AUCTION_V2_ENABLED), except for a
 * client that can only draw the legacy auction (`legacyClient`: the store app). A match
 * already running is found in whichever store holds it, so flipping the flag
 * never strands anyone: legacy matches finish as legacy, 2.0 matches as 2.0.
 */

export const AUCTION_QUEUE_MAX_SEATS = Math.max(AUCTION_SEAT_COUNT, AUCTION2_SEAT_COUNT);

export function isAuction2Enabled(): boolean {
  return config.AUCTION_V2_ENABLED;
}

/** Humans the queue gathers before it starts a match without bots. */
export function auctionQueueSeatCount(legacyClient = false): number {
  return isAuction2Enabled() && !legacyClient ? AUCTION2_SEAT_COUNT : AUCTION_SEAT_COUNT;
}

export interface StartedAuctionMatch {
  matchId: string;
  formation: FormationName;
  seats: readonly AuctionPlayer[];
  mode: 'legacy' | 'v2';
}

export async function startAuctionMatchInCurrentMode(
  io: QuizballServer,
  input: StartAuctionMatchForHumansInput,
  options: AuctionStartAiMatchOptions = {},
  legacyClient = false
): Promise<StartedAuctionMatch> {
  if (isAuction2Enabled() && !legacyClient) {
    const saved = await startAuction2MatchForHumans(io, input, options);
    return { matchId: saved.matchId, formation: saved.formation, seats: saved.seats, mode: 'v2' };
  }
  const saved = await startAuctionMatchForHumans(io, input, options);
  return { matchId: saved.matchId, formation: saved.formation, seats: saved.seats, mode: 'legacy' };
}

/**
 * Someone here is connected from a client that cannot draw Auction 2.0. Which of their devices will play is unknown, and
 * every client draws the legacy auction, so one is enough; so is a lookup that fails. A room with more people than the
 * legacy auction seats could not start at all that way: there the released app (it declares games) counts only when its
 * player has no other client open.
 */
export async function anyLegacyAuctionClient(io: QuizballServer, userIds: readonly string[]): Promise<boolean> {
  try {
    const sockets = await Promise.all(userIds.map((userId) => io.in(`user:${userId}`).fetchSockets()));
    const legacy = (socket: { data: unknown }) => (socket.data as { legacyClient?: boolean }).legacyClient === true;
    const declaresNothing = (socket: { data: unknown }) => !(socket.data as { games?: readonly string[] }).games?.length;
    return userIds.length > AUCTION_SEAT_COUNT
      ? sockets.some((own) => own.some((socket) => legacy(socket) && (declaresNothing(socket) || own.every(legacy))))
      : sockets.flat().some(legacy);
  } catch {
    return true;
  }
}

/** True once a match with this id has been saved, in either mode (the queue's "did the start commit?" check). */
export async function auctionMatchExists(matchId: string): Promise<boolean> {
  const [legacy, v2] = await Promise.all([
    auctionStateStore.load(matchId),
    auction2StateStore.load(matchId),
  ]);
  return Boolean(legacy || v2);
}

/** A failed read throws (here and below): taken for "no match", it would cost the player the way back and allow a second table. */
export async function activeAuctionMatchIdForUser(userId: string): Promise<string | null> {
  const [legacy, v2] = await Promise.all([
    auctionStateStore.getActiveMatchIdForUser(userId).catch(noMatchWithoutRedis),
    auction2StateStore.getActiveMatchIdForUser(userId).catch(noMatchWithoutRedis),
  ]);
  return v2 ?? legacy;
}

/** Still genuinely seated in a live match (not finished, not quit), in either mode. */
export async function isUserInLiveAuctionMatchAnyMode(matchId: string, userId: string): Promise<boolean> {
  const legacy = await auctionStateStore.load(matchId);
  if (legacy) {
    if (legacy.phase === 'finished') return false;
    const seat = findAuctionSeatByUserId(legacy, userId);
    return Boolean(seat && !seat.isBot && !seat.forfeited);
  }
  const v2 = await auction2StateStore.load(matchId);
  if (!v2 || v2.phase === 'finished') return false;
  const seat = findAuction2SeatByUserId(v2, userId);
  return Boolean(seat && !seat.forfeited && !seat.leftReplay);
}

export async function rejoinAuctionMatchAnyMode(
  io: QuizballServer,
  socket: QuizballSocket,
  matchId: string
): Promise<boolean> {
  if (await auction2StateStore.load(matchId)) {
    return syncAuction2Socket(io, socket, matchId);
  }
  return rejoinAuctionMatch(io, socket, matchId);
}

export async function clearAuctionUserMatchIndexAnyMode(userId: string, expectedMatchId?: string): Promise<void> {
  await Promise.all([
    auctionStateStore.clearUserMatchIndex(userId, expectedMatchId),
    auction2StateStore.clearUserMatchIndex(userId, expectedMatchId),
  ]);
}
