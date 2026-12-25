import { logger } from '../../core/logger.js';
import { EMOTES, type Emote } from '../../modules/emotes/emotes.constants.js';
import { boughtEmotes, emoteDue, firstTimeSaid } from '../../modules/emotes/emotes.service.js';
import { rankRepo } from '../../modules/rank/rank.repo.js';
import type { QuizballServer, QuizballSocket } from '../socket-server.js';

/** The ranked matches with emotes besides the Auction, which has its own (auction2:react): Kickoff and Tic Tac Toe. */
export type EmoteSource = 'room' | 'grid';
type Asked = { source: EmoteSource; matchId: string };

const KEEP_MS = 10 * 60_000;
const GAMES: ReadonlySet<string> = new Set(['zone_match', 'football_grid']);
/** A table's seats never change; what a player has bought may, so that is read again after a while. */
const tables = new Map<string, { at: number; contest: string; seats: string[] }>();
const owned = new Map<string, { at: number; emotes: Emote[] }>();
const OWNED_MS = 60_000;

const keep = <T extends { at: number }>(map: Map<string, T>, key: string, value: T) => {
  map.set(key, value);
  if (map.size > 5_000) for (const [other, entry] of map) if (value.at - entry.at > KEEP_MS) map.delete(other);
};

async function tableOf({ source, matchId }: Asked, now: number) {
  const key = `${source}:${matchId}`;
  const held = tables.get(key);
  if (held && now - held.at < KEEP_MS) return held;
  const table = await rankRepo.pinnedTable(source, matchId);
  if (!table || !GAMES.has(table.game_key)) return null;
  // (A Tic Tac Toe series is one match: a line said in its first game is not said again in its last.)
  const entry = { at: now, contest: source === 'grid' ? await rankRepo.gridContest(matchId) : matchId, seats: table.seats.map((seat) => seat.userId) };
  keep(tables, key, entry);
  return entry;
}

async function emotesOf(userId: string, now: number): Promise<Emote[]> {
  const held = owned.get(userId);
  if (held && now - held.at < OWNED_MS) return held.emotes;
  const bought = (await boughtEmotes([userId])).get(userId) ?? [];
  const entry = { at: now, emotes: EMOTES.filter((kind) => bought.includes(kind)) };
  keep(owned, userId, entry);
  return entry.emotes;
}

export const matchEmotesRealtimeService = {
  /** What the asker may send in this match: nothing outside a ranked one, or when he has bought none. */
  async handleGet(socket: QuizballSocket, data: Asked): Promise<void> {
    try {
      const now = Date.now();
      const userId = socket.data.user.id;
      const table = await tableOf(data, now);
      socket.emit('match:emotes', { ...data, owned: table?.seats.includes(userId) ? await emotesOf(userId, now) : [] });
    } catch (error) {
      logger.warn({ err: error, ...data }, 'Emotes unavailable');
    }
  },

  /** An emote for both players' screens. One not bought, too soon or already said is dropped: the sender's screen shows it as such. */
  async handleSend(io: QuizballServer, socket: QuizballSocket, data: Asked & { kind: Emote }): Promise<void> {
    try {
      const now = Date.now();
      const userId = socket.data.user.id;
      const table = await tableOf(data, now);
      if (!table?.seats.includes(userId)) return;
      if (!(await emotesOf(userId, now)).includes(data.kind)) return;
      if (!emoteDue(table.contest, userId, now) || !firstTimeSaid(table.contest, userId, data.kind, now)) return;
      const shown = { ...data, userId, at: new Date(now).toISOString() };
      for (const seat of table.seats) io.to(`user:${seat}`).emit('match:emote', shown);
    } catch (error) {
      logger.warn({ err: error, source: data.source, matchId: data.matchId }, 'An emote could not be sent');
    }
  },

  /** For tests. */
  forget(): void { tables.clear(); owned.clear(); },
};
