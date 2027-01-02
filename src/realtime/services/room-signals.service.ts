import { z } from 'zod';
import { logger } from '../../core/logger.js';
import { roomRepo } from '../../modules/room/room.repo.js';
import type { QuizballServer, QuizballSocket } from '../socket-server.js';

/**
 * What the other player of a 1v1 room match is doing this very moment, sent straight to the rival's screen: no database,
 * no queue, nothing kept. The match itself never reads one; the state that follows (room:state) is what counts, and a
 * lost signal costs nothing. Never which option was tapped or what was guessed: an answer is told as right or wrong and
 * how long it took (owner 2027-01-01), a guess only as made.
 */
const key = z.number().int().min(0).max(1_000_000);
export const roomSignalSchema = z.discriminatedUnion('kind', [
  /** The category tile under the attacker's finger or pointer (`key`: the round); null once it leaves them. */
  z.object({ kind: z.literal('touch'), key, categoryId: z.string().min(1).max(64).nullable() }).strict(),
  /** The first digit of a number guess (`key`: the number question). */
  z.object({ kind: z.literal('typing'), key }).strict(),
]);
export type RoomSignal = z.infer<typeof roomSignalSchema>;
/** Sent by the server itself once an answer or a guess is in (`key`: the question). */
export type RoomSignalOut = RoomSignal | { kind: 'answered'; key: number; right?: boolean; ms?: number } | { kind: 'guessed'; key: number };

const payloadSchema = z.object({ matchId: z.string().uuid(), signal: roomSignalSchema });

const KEEP_MS = 10 * 60_000;
const MAX_KEPT = 5_000;
/** A finger sliding over the tiles sends several a second; anything faster is dropped. */
const MIN_GAP_MS = 60;

const seatsOf = new Map<string, { at: number; userIds: readonly string[] }>();
const lastSent = new WeakMap<object, number>();

function remember(matchId: string, userIds: readonly string[], now = Date.now()): void {
  if (userIds.length !== 2) return;
  seatsOf.set(matchId, { at: now, userIds });
  if (seatsOf.size > MAX_KEPT) for (const [id, entry] of seatsOf) if (now - entry.at > KEEP_MS) seatsOf.delete(id);
}

async function seats(matchId: string): Promise<readonly string[]> {
  const held = seatsOf.get(matchId);
  if (held && Date.now() - held.at < KEEP_MS) return held.userIds;
  const userIds = (await roomRepo.seats(undefined, matchId)).map((s) => s.user_id);
  remember(matchId, userIds);
  return userIds.length === 2 ? userIds : [];
}

/** To the other seat only. */
async function relay(io: QuizballServer, matchId: string, fromUserId: string, signal: RoomSignalOut): Promise<void> {
  const users = await seats(matchId);
  if (!users.includes(fromUserId)) return;
  const rival = users.find((id) => id !== fromUserId);
  if (rival) io.to(`user:${rival}`).emit('room:signal', { matchId, signal });
}

export const roomSignalsService = {
  remember,

  handle(io: QuizballServer, socket: QuizballSocket, raw: unknown): void {
    const now = performance.now();
    if (now - (lastSent.get(socket) ?? -Infinity) < MIN_GAP_MS) return;
    const parsed = payloadSchema.safeParse(raw);
    // Only from a screen seated in this very match.
    if (!parsed.success || socket.data.roomMatchId !== parsed.data.matchId) return;
    lastSent.set(socket, now);
    this.say(io, parsed.data.matchId, socket.data.user.id, parsed.data.signal);
  },

  /** Never fails or holds up the match. */
  say(io: QuizballServer, matchId: string, fromUserId: string, signal: RoomSignalOut): void {
    void relay(io, matchId, fromUserId, signal).catch((error) => logger.debug({ error, matchId }, 'Room signal not sent'));
  },

  /** An answer (or a number guess) was taken: the rival's screen hears it ahead of the state. */
  taken(io: QuizballServer, matchId: string, fromUserId: string, command: unknown, told?: { right: boolean; ms: number } | null): void {
    const cmd = command as { type?: unknown; key?: unknown } | null;
    if (typeof cmd?.key !== 'number') return;
    if (cmd.type === 'answer') this.say(io, matchId, fromUserId, { kind: 'answered', key: cmd.key, ...(told ? { right: told.right, ms: told.ms } : {}) });
    else if (cmd.type === 'guess') this.say(io, matchId, fromUserId, { kind: 'guessed', key: cmd.key });
  },

  /** For tests. */
  forget(): void { seatsOf.clear(); },
};
