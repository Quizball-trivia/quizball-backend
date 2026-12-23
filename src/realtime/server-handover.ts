import { logger } from '../core/logger.js';
import { auctionStateStore } from '../modules/auction/auction-state.store.js';
import { auction2StateStore } from '../modules/auction/v2/auction2-state.store.js';
import { roomRepo } from '../modules/room/room.repo.js';
import { rankedBotPreparingKey } from './ranked-matchmaking-keys.js';
import { getRedisClient } from './redis.js';
import { isStartingPractice } from './services/practice-start-delay.js';
import { userSessionGuardService } from './services/user-session-guard.service.js';
import { anotherServerIsServing } from './serving-servers.js';
import type { QuizballServer, QuizballSocket } from './socket-server.js';

/** Set by hand to cut a running hand-over short (the old build is the broken one). */
export const HANDOVER_FAST_KEY = 'deploy:handover:fast';

const TICK_MS = 1_000;
/** A socket this young may not have its game bound yet. */
const SETTLED_AFTER_MS = 15_000;
/** What a player has just done may not show in the lookups yet. */
const ACTION_SETTLES_MS = 2_000;
const RECHECK_MS = 5_000;
/** Still in a match room: the lookup only finds the ones whose match has ended since. */
const RECHECK_IN_MATCH_MS = 15_000;
/** Longer than a ranked pre-match lobby stands before its draft. */
const LOBBY_STANDS_MS = 15_000;
const MAX_CHECKS_PER_TICK = 25;
const SUCCESSOR_CHECK_MS = 5_000;
/** This long without another server and there is nobody to hand over to. */
const SUCCESSOR_GONE_MS = 30_000;
const LOOKUP_TIMEOUT_MS = 5_000;

export interface HandoverPlan {
  /** Idle players leave evenly over this long. */
  idleMs: number;
  /** From here on everybody still connected is moved, game or not. */
  forceAtMs: number;
  forceMs: number;
  /** Sockets are gone, the process lives on: local countdowns and checks run out. */
  lingerMs: number;
  /** Kept free for closing everything. */
  closeMs: number;
}

/** Splits what the platform allows between SIGTERM and SIGKILL. */
export function handoverPlan(graceMs: number): HandoverPlan {
  const closeMs = Math.min(38_000, graceMs * 0.4);
  const lingerMs = Math.min(25_000, graceMs * 0.15);
  const forceMs = Math.min(10_000, graceMs * 0.1);
  const forceAtMs = graceMs - closeMs - lingerMs - forceMs;
  return { idleMs: Math.min(60_000, forceAtMs * 0.8), forceAtMs, forceMs, lingerMs, closeMs };
}

export interface HandoverSummary {
  successor: boolean;
  connected: number;
  movedIdle: number;
  movedFromLobby: number;
  /** Still in a game, a search or a lobby when the time was up. */
  movedAtTheEnd: number;
  ms: number;
}

/** What a player is in the middle of; `lobby:<id>` while they wait in one. */
export type PlayerBusy = 'no' | 'yes' | `lobby:${string}`;

interface HandoverDeps {
  /** null: could not be read. */
  successor: () => Promise<boolean | null>;
  busy: (userIds: string[]) => Promise<Map<string, PlayerBusy>>;
  cutShort: () => Promise<boolean>;
}

interface HandoverHooks {
  /** Another server serves: it does the shared work from now on. */
  onSuccessor: () => Promise<void>;
  /** The players are gone: whatever this server still starts would die with it. */
  onPlayersGone: () => Promise<void>;
}

const beingPaired = (userIds: string[]) => Promise.all(userIds.map(async (userId) => (
  isStartingPractice(userId) || await userSessionGuardService.pairingInFlight(userId) || (await getRedisClient()?.exists(rankedBotPreparingKey(userId))) === 1
)));

/** The session resolver knows matches, lobbies, duels and searches; online tables and auctions are kept elsewhere. */
export async function playersBusy(userIds: string[]): Promise<Map<string, PlayerBusy>> {
  // Between a search and its match a player is only marked as being paired: asked on both sides of the other lookups.
  const pairedBefore = await beingPaired(userIds);
  const [states, seated, auctions] = await Promise.all([
    userSessionGuardService.resolveStates(userIds),
    roomRepo.usersInLiveMatches(userIds),
    Promise.all(userIds.map(async (userId) => (
      await auctionStateStore.getActiveMatchIdForUser(userId) ?? await auction2StateStore.getActiveMatchIdForUser(userId)
    ))),
  ]);
  const pairedAfter = await beingPaired(userIds);
  return new Map(userIds.map((userId, index) => {
    const state = states.get(userId);
    if (!state || seated.has(userId) || auctions[index] || pairedBefore[index] || pairedAfter[index]) return [userId, 'yes'];
    if (state.state === 'IN_WAITING_LOBBY' && state.primaryLobbyStatus === 'waiting') return [userId, `lobby:${state.waitingLobbyId}`];
    return [userId, state.state === 'IDLE' ? 'no' : 'yes'];
  }));
}

const liveDeps: HandoverDeps = {
  successor: anotherServerIsServing,
  busy: playersBusy,
  cutShort: async () => {
    const redis = getRedisClient();
    return Boolean(redis?.isReady && (await redis.exists(HANDOVER_FAST_KEY)) === 1);
  },
};

const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** A stuck lookup counts as a failed one: the clock towards the end of the process does not wait. */
async function orElse<T>(lookup: () => Promise<T>, fallback: T, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      lookup(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), LOOKUP_TIMEOUT_MS); }),
    ]);
  } catch (error) {
    logger.warn({ error, what }, 'Hand-over lookup failed');
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

function socketsToMove(io: QuizballServer): QuizballSocket[] {
  return ([...io.sockets.sockets.values()] as QuizballSocket[]).filter((socket) => !socket.data.serverMove);
}

const inRoom = (socket: Pick<QuizballSocket, 'rooms'>, prefix: string) => [...socket.rooms].some((room) => room.startsWith(prefix));

/** Closes the connection the way a network drop does: the client comes back by itself (a kick would keep it away). */
function move(socket: QuizballSocket): void {
  socket.data.serverMove = true;
  socket.conn.close();
}

/**
 * From here on nobody new gets in, and everybody who is in leaves, also those still signing in. A connection with
 * something left to send closes after that; `evenIfUnsent` does not wait for it (a dead line never drains).
 */
export function closeToPlayers(io: QuizballServer, evenIfUnsent = false): void {
  // A refused handshake is retried by the client, and lands on a server that stays.
  io.engine.opts.allowRequest = (_req, done) => done('stopping', false);
  for (const socket of socketsToMove(io)) move(socket);
  const connections = (io.engine as unknown as { clients: Record<string, { close: (discard?: boolean) => void }> }).clients;
  for (const connection of Object.values(connections)) connection.close(evenIfUnsent);
}

/**
 * Hands this server's players to the servers that stay, before it stops. Idle players go first and slowly, players in
 * a game when it has ended, and whoever is left shortly before the platform kills the process.
 */
export async function handOverPlayers(
  io: QuizballServer,
  graceMs: number,
  hooks: HandoverHooks,
  deps: HandoverDeps = liveDeps,
): Promise<HandoverSummary> {
  const plan = handoverPlan(graceMs);
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;
  const summary: HandoverSummary = {
    successor: false, connected: socketsToMove(io).length, movedIdle: 0, movedFromLobby: 0, movedAtTheEnd: 0, ms: 0,
  };

  // A new server lists itself a moment after it is ready, so one look can be too early.
  const successorWaitMs = Math.min(10_000, plan.forceAtMs * 0.6);
  let nobodySince: number | null = null;
  for (;;) {
    const answer = await orElse(deps.successor, null, 'successor');
    summary.successor = answer === true;
    // Unreadable is not "nobody": the games here go on meanwhile.
    nobodySince = answer === false ? nobodySince ?? elapsed() : null;
    if (summary.successor || elapsed() >= plan.forceAtMs) break;
    if (nobodySince !== null && elapsed() - nobodySince >= successorWaitMs) break;
    await wait(TICK_MS);
  }
  const shared = summary.successor
    ? hooks.onSuccessor().catch((error) => logger.error({ error }, 'Shared work could not be left to the other servers'))
    : null;

  /** When a socket may be looked at again, and what it was free for the last time. */
  const seen = new Map<string, { nextAt: number; free: PlayerBusy | null }>();
  /** Whoever was free last time first, then the longest overdue: many running games must not hold up the others. */
  const turn = (socket: QuizballSocket) => {
    const last = seen.get(socket.id);
    return !last || last.free ? 0 : last.nextAt;
  };
  const idleBy = elapsed() + plan.idleMs;
  let successorSeenAt = Date.now();
  let successorCheckAt = Date.now() + SUCCESSOR_CHECK_MS;
  let successorNow = true;

  while (summary.successor && elapsed() < plan.forceAtMs && socketsToMove(io).length > 0) {
    const now = Date.now();
    if (now >= successorCheckAt) {
      successorCheckAt = now + SUCCESSOR_CHECK_MS;
      const answer = await orElse(deps.successor, null, 'successor');
      successorNow = answer === true;
      // Unreadable is not gone: without Redis nobody can say, and the games here go on.
      if (answer !== false) successorSeenAt = Date.now();
      if (Date.now() - successorSeenAt > SUCCESSOR_GONE_MS) {
        logger.warn('No server left to hand over to; closing');
        summary.successor = false;
        break;
      }
      if (await orElse(deps.cutShort, false, 'cut short')) {
        logger.warn({ connected: socketsToMove(io).length }, 'Hand-over cut short by hand');
        break;
      }
    }
    const due = successorNow ? socketsToMove(io).filter((socket) => (
      now - (socket.data.connectedAt ?? now) >= SETTLED_AFTER_MS
      && (seen.get(socket.id)?.nextAt ?? 0) <= now
      // A live show has its own seats; nobody is taken out of one early.
      && !inRoom(socket, 'wl:')
    )).sort((a, b) => turn(a) - turn(b)) : [];
    // Even pace: what is left, over the time left for it. Players freed by a finished game later on follow at once.
    const ticksLeft = Math.max(1, Math.ceil((idleBy - elapsed()) / TICK_MS));
    const batch = due.slice(0, Math.min(MAX_CHECKS_PER_TICK, Math.ceil((due.length * 2) / ticksLeft)));
    if (batch.length > 0) {
      const busy = await orElse(() => deps.busy([...new Set(batch.map((socket) => socket.data.user.id))]), null, 'players');
      // After the idle ones, and well before their next game starts here.
      const lobbiesToo = elapsed() > Math.min(plan.idleMs, plan.forceAtMs / 2);
      for (const socket of busy ? batch : []) {
        const found = busy!.get(socket.data.user.id) ?? 'yes';
        const waiting = found.startsWith('lobby:');
        const free = found === 'no' || (waiting && lobbiesToo);
        // The same answer twice in a row: a result screen gets its last messages, a tap on Play in between keeps the
        // player here, and a lobby that is about to become a match has done so.
        const quiet = now - (socket.data.lastActionAt ?? 0) >= ACTION_SETTLES_MS;
        if (free && quiet && seen.get(socket.id)?.free === found) {
          move(socket);
          if (waiting) summary.movedFromLobby += 1; else summary.movedIdle += 1;
          seen.delete(socket.id);
          continue;
        }
        const inMatch = inRoom(socket, 'match:') || inRoom(socket, 'grid:');
        const again = free ? (waiting ? LOBBY_STANDS_MS : inMatch ? RECHECK_MS : TICK_MS) : inMatch ? RECHECK_IN_MATCH_MS : RECHECK_MS;
        seen.set(socket.id, { nextAt: now + again, free: free ? found : null });
      }
    }
    await wait(TICK_MS);
  }

  // Whoever is left, a few at a time.
  const forceUntil = summary.successor ? Math.min(elapsed() + plan.forceMs, graceMs - plan.closeMs) : elapsed();
  for (;;) {
    const left = socketsToMove(io);
    const ticks = Math.max(1, Math.ceil((forceUntil - elapsed()) / 500));
    for (const socket of left.slice(0, Math.ceil(left.length / ticks))) {
      move(socket);
      summary.movedAtTheEnd += 1;
    }
    if (ticks === 1 || left.length === 0) break;
    await wait(500);
  }
  closeToPlayers(io);

  // First nothing new, then the wait for what has begun.
  await shared;
  await hooks.onPlayersGone().catch((error) => logger.error({ error }, 'Realtime loops could not be stopped'));
  const lingerMs = summary.successor ? plan.lingerMs : Math.min(1_000, plan.lingerMs);
  await wait(Math.max(0, Math.min(lingerMs, graceMs - plan.closeMs - elapsed())));
  summary.ms = elapsed();
  return summary;
}
