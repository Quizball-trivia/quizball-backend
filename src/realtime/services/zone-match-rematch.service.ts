import { sql } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import { isKickOffQueueOpen } from '../../modules/room/room.config.js';
import { clientCanPlay } from '../../modules/room/room.registry.js';
import { ZONE_MATCH_PAID_VERSION } from '../../modules/room/games/zone-match/zone-match.room.js';
import { getRedisClient } from '../redis.js';
import type { QuizballServer, QuizballSocket } from '../socket-server.js';
import type { ZoneMatchRematchPayload } from '../socket.types.js';
import { zoneMatchMatchmakingService, type RematchPlayer } from './zone-match-matchmaking.service.js';

/**
 * Kickoff's rematch: after a queue match that was played to its end, the same two may play again if both ask within a
 * short time. Kept in one Redis hash per finished match; the new match is an ordinary queue match.
 *
 * Its waits are plain timers of the replica that heard the ask: lost with it, the screen's own timeout closes the offer.
 */

const KEY = 'zone_match:rematch:';
const TTL_SEC = 300;
/** A result is still on screen this long after the match (the winning goal's replay and the celebration included). */
const OFFER_MS = 3 * 60_000;
/** How long an ask waits for the other player. */
export const REMATCH_WAIT_MS = 25_000;
/** At most this many matches in a row between the same two (rank points are not to be traded), counted over two hours. */
const IN_A_ROW = 3;

type RivalKind = 'human' | 'roster' | 'other';
/** `until`: when the offer runs out (epoch ms); an ask made before that may still be answered. */
interface Rival { id: string; kind: RivalKind; until: number }
/** What a computer rival will do, drawn once per match: like people, most of them go. */
export interface RivalPlan { asksAt: number | null; accepts: boolean; leavesAt: number }

const between = (lo: number, hi: number) => Math.round(lo + Math.random() * (hi - lo));
export function drawPlan(kind: RivalKind, roll = Math.random()): RivalPlan {
  const asks = kind === 'roster' && roll < 0.15;
  return { asksAt: asks ? between(3_000, 9_000) : null, accepts: kind === 'roster' && roll < 0.55, leavesAt: asks ? between(24_000, 32_000) : between(9_000, 28_000) };
}

const later = (ms: number, what: string, work: () => Promise<void>) => {
  setTimeout(() => { void work().catch((error) => logger.warn({ error, what }, 'Kickoff rematch step failed')); }, ms).unref();
};

const redisNow = () => {
  const redis = getRedisClient();
  return redis?.isOpen ? redis : null;
};

/** The rival to play again, if this match may have a rematch at all. */
async function rivalIn(matchId: string, userId: string): Promise<Rival | null> {
  const seats = await sql<Array<{ user_id: string; is_ai: boolean; ai_kind: string | null; ago_ms: number }>>`
    SELECT s.user_id, u.is_ai, u.ai_kind, (extract(epoch FROM clock_timestamp() - m.ended_at) * 1000)::float8 AS ago_ms
    FROM room_matches m JOIN room_seats s ON s.match_id = m.id AND s.admitted JOIN users u ON u.id = s.user_id
    WHERE m.id = ${matchId} AND m.game = 'zone_match' AND m.origin = 'queue' AND m.status = 'completed'
      AND m.ended_at > clock_timestamp() - make_interval(secs => ${OFFER_MS / 1000}) AND m.state->'end'->>'reason' = 'score'`;
  const rival = seats.find((s) => s.user_id !== userId);
  if (seats.length !== 2 || !rival || !seats.some((s) => s.user_id === userId)) return null;
  const [{ met }] = await sql<Array<{ met: number }>>`
    SELECT count(*)::int AS met
    FROM room_seats a JOIN room_seats b ON b.match_id = a.match_id AND b.user_id = ${rival.user_id} JOIN room_matches m ON m.id = a.match_id
    WHERE a.user_id = ${userId} AND m.game = 'zone_match' AND m.origin = 'queue' AND m.status = 'completed' AND m.ended_at > now() - interval '2 hours'`;
  if (met >= IN_A_ROW) return null;
  return { id: rival.user_id, kind: !rival.is_ai ? 'human' : rival.ai_kind === 'persistent' ? 'roster' : 'other', until: Date.now() + OFFER_MS - Number(rival.ago_ms) };
}

const key = (matchId: string) => `${KEY}${matchId}`;
const send = (io: QuizballServer, userId: string, payload: ZoneMatchRematchPayload) => { io.to(`user:${userId}`).emit('zone:rematch', payload); };

function stateFor(offer: Record<string, string>, matchId: string, userId: string, rivalId: string): ZoneMatchRematchPayload {
  if (offer.next) return { matchId, state: 'matched', nextMatchId: offer.next };
  if (offer.end === 'closed') return { matchId, state: 'closed' };
  if (offer[`ask:${userId}`]) return { matchId, state: 'waiting' };
  return { matchId, state: offer[`ask:${rivalId}`] ? 'asked' : 'open' };
}

/** Ends the offer for both, unless it already ended or a match is being started. */
async function close(io: QuizballServer, matchId: string, userIds: string[]): Promise<void> {
  const redis = redisNow();
  if (!redis || !(await redis.hSetNX(key(matchId), 'end', 'closed'))) return;
  for (const userId of userIds) send(io, userId, { matchId, state: 'closed' });
}

/** Both want it. Whoever ends the offer first (this start, a leave, a timeout) decides. */
async function begin(io: QuizballServer, matchId: string, userId: string, rival: Rival): Promise<void> {
  const redis = redisNow();
  if (!redis || !(await redis.hSetNX(key(matchId), 'end', 'started'))) return;
  const people = rival.kind === 'human' ? [userId, rival.id] : [userId];
  let next: string | null = null;
  try {
    const asks = await redis.hmGet(key(matchId), people.map((id) => `ask:${id}`));
    const players = asks.map((raw) => (raw ? (JSON.parse(raw) as RematchPlayer) : null));
    // Only for tabs still showing this full time: nobody is put into a match they walked away from.
    const here = await Promise.all(players.map(async (p) => !!p && (await io.in(`user:${p.userId}`).fetchSockets()).some((s) => s.id === p.socketId)));
    if (here.every(Boolean)) next = await zoneMatchMatchmakingService.startRematch(io, players as RematchPlayer[], rival.kind === 'human' ? null : rival.id);
  } catch (error) {
    logger.warn({ error, matchId }, 'Kickoff rematch start failed');
  }
  await redis.hSet(key(matchId), next ? 'next' : 'end', next ?? 'closed');
  for (const id of people) send(io, id, next ? { matchId, state: 'matched', nextMatchId: next } : { matchId, state: 'closed' });
}

async function playRival(io: QuizballServer, matchId: string, userId: string, rival: Rival): Promise<void> {
  const redis = redisNow();
  const plan = drawPlan(rival.kind);
  // One plan per match, whichever tab or replica looked first.
  if (!redis || !(await redis.hSetNX(key(matchId), 'plan', JSON.stringify(plan)))) return;
  if (plan.asksAt !== null) {
    later(plan.asksAt, 'rival asks', async () => {
      const offer = await redis.hGetAll(key(matchId));
      if (offer.end || offer[`ask:${userId}`] || Date.now() > rival.until) return;
      await redis.hSet(key(matchId), `ask:${rival.id}`, '1');
      send(io, userId, { matchId, state: 'asked' });
    });
  }
  later(plan.leavesAt, 'rival leaves', async () => {
    // Asked meanwhile: the answer to that decides.
    if (!(await redis.hExists(key(matchId), `ask:${userId}`))) await close(io, matchId, [userId]);
  });
}

export const zoneMatchRematchService = {
  async handle(io: QuizballServer, socket: QuizballSocket, matchId: string, action: 'look' | 'ask' | 'leave'): Promise<void> {
    const redis = redisNow();
    const userId = socket.data.user.id;
    const closed = () => { socket.emit('zone:rematch', { matchId, state: 'closed' }); };
    if (!redis || !isKickOffQueueOpen() || !clientCanPlay('zone_match', socket.data.games, ZONE_MATCH_PAID_VERSION)) return closed();
    const known = await redis.hGet(key(matchId), `rival:${userId}`);
    let rival = known ? (JSON.parse(known) as Rival) : null;
    if (!rival) {
      rival = await rivalIn(matchId, userId);
      if (!rival) return action === 'leave' ? undefined : closed();
      await redis.multi().hSet(key(matchId), `rival:${userId}`, JSON.stringify(rival)).expire(key(matchId), TTL_SEC).exec();
      if (rival.kind !== 'human' && action !== 'leave') await playRival(io, matchId, userId, rival);
    }
    // (Also from a player who never looked: the other one may already be waiting for them.)
    if (action === 'leave') return close(io, matchId, rival.kind === 'human' ? [userId, rival.id] : [userId]);
    const found = rival;
    if (action === 'ask') {
      const before = await redis.hGetAll(key(matchId));
      const late = Date.now() > found.until && !before[`ask:${userId}`] && !before[`ask:${found.id}`];
      if (late) await close(io, matchId, found.kind === 'human' ? [userId, found.id] : [userId]);
      else if (!before.end) {
        const player: RematchPlayer = { userId, isGuest: socket.data.user.is_guest === true, socketId: socket.id };
        // (A screen that reconnected asks again: only the tab it asks from changes.)
        await redis.hSet(key(matchId), `ask:${userId}`, JSON.stringify(player));
        const asked = !!before[`ask:${userId}`];
        const theirs = await redis.hExists(key(matchId), `ask:${found.id}`);
        socket.emit('zone:rematch', { matchId, state: 'waiting' });
        if (found.kind === 'human') {
          if (theirs) return begin(io, matchId, userId, found);
          send(io, found.id, { matchId, state: 'asked' });
          if (!asked) {
            // Not even connected any more: no use waiting the whole time for them.
            const gone = (await io.in(`user:${found.id}`).fetchSockets()).length === 0;
            later(gone ? between(3_000, 6_000) : REMATCH_WAIT_MS, 'ask expires', () => close(io, matchId, [userId, found.id]));
          }
        } else if (!asked) {
          const plan = JSON.parse((await redis.hGet(key(matchId), 'plan')) ?? 'null') as RivalPlan | null;
          if (theirs) return begin(io, matchId, userId, found);
          if (plan?.accepts) later(between(1_500, 6_000), 'rival accepts', () => begin(io, matchId, userId, found));
          else later(between(2_000, 9_000), 'rival declines', () => close(io, matchId, [userId]));
        }
        return;
      }
    }
    socket.emit('zone:rematch', stateFor(await redis.hGetAll(key(matchId)), matchId, userId, found.id));
  },
};
