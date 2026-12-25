import { logger } from '../../core/logger.js';
import { EMOTES, FREE_WORDS, type Emote, type EmoteGame, type MatchEmote } from '../../modules/emotes/emotes.constants.js';
import { boughtEmotes, emoteDue, firstTimeSaid } from '../../modules/emotes/emotes.service.js';
import { rankRepo } from '../../modules/rank/rank.repo.js';
import type { QuizballServer, QuizballSocket } from '../socket-server.js';

/** The ranked matches with emotes besides the Auction, which has its own (auction2:react): Kickoff and Tic Tac Toe. */
export type EmoteSource = 'room' | 'grid';
type Asked = { source: EmoteSource; matchId: string };

const KEEP_MS = 10 * 60_000;
const isGame = (key: string): key is EmoteGame => Object.hasOwn(FREE_WORDS, key);
/** A table's seats never change; what a player has bought may, so that is read again after a while. */
const tables = new Map<string, { at: number; game: EmoteGame; contest: string; seats: string[] }>();
const owned = new Map<string, { at: number; emotes: Emote[] }>();
const OWNED_MS = 60_000;
/** A player opening a match is told what he has now: the pack may have been bought a moment ago. */
const FRESH_MS = 5_000;

const keep = <T extends { at: number }>(map: Map<string, T>, key: string, value: T) => {
  map.set(key, value);
  if (map.size > 5_000) for (const [other, entry] of map) if (value.at - entry.at > KEEP_MS) map.delete(other);
};

async function tableOf({ source, matchId }: Asked, now: number) {
  const key = `${source}:${matchId}`;
  const held = tables.get(key);
  if (held && now - held.at < KEEP_MS) return held;
  const table = await rankRepo.pinnedTable(source, matchId);
  if (!table || !isGame(table.game_key)) return null;
  // (A Tic Tac Toe series is one match: a line said in its first game is not said again in its last.)
  const entry = { at: now, game: table.game_key, contest: source === 'grid' ? await rankRepo.gridContest(matchId) : matchId, seats: table.seats.map((seat) => seat.userId) };
  keep(tables, key, entry);
  return entry;
}

async function boughtBy(userId: string, now: number, maxAge = OWNED_MS): Promise<Emote[]> {
  const held = owned.get(userId);
  if (held && now - held.at < maxAge) return held.emotes;
  const bought = (await boughtEmotes([userId])).get(userId) ?? [];
  const entry = { at: now, emotes: EMOTES.filter((kind) => bought.includes(kind)) };
  keep(owned, userId, entry);
  return entry.emotes;
}

/** The game's two free words, then what the player has bought. A failed read still leaves him the words. */
async function emotesOf(game: EmoteGame, userId: string, now: number, maxAge?: number): Promise<MatchEmote[]> {
  const bought = await boughtBy(userId, now, maxAge).catch((error) => {
    logger.warn({ err: error, userId }, 'Bought emotes could not be read');
    return [];
  });
  return [...FREE_WORDS[game], ...bought];
}

export const matchEmotesRealtimeService = {
  /** What the asker may send in this match: nothing outside a ranked one. */
  async handleGet(socket: QuizballSocket, data: Asked): Promise<void> {
    try {
      const now = Date.now();
      const userId = socket.data.user.id;
      const table = await tableOf(data, now);
      socket.emit('match:emotes', { ...data, owned: table?.seats.includes(userId) ? await emotesOf(table.game, userId, now, FRESH_MS) : [] });
    } catch (error) {
      logger.warn({ err: error, ...data }, 'Emotes unavailable');
    }
  },

  /** An emote for both players' screens. One not bought, too soon or already said is dropped: the sender's screen shows it as such. */
  async handleSend(io: QuizballServer, socket: QuizballSocket, data: Asked & { kind: MatchEmote }): Promise<void> {
    try {
      const now = Date.now();
      const userId = socket.data.user.id;
      const table = await tableOf(data, now);
      if (!table?.seats.includes(userId)) return;
      if (!(FREE_WORDS[table.game] as readonly string[]).includes(data.kind) && !(await emotesOf(table.game, userId, now)).includes(data.kind)) return;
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
