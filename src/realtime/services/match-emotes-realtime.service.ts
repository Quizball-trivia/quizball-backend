import { logger } from '../../core/logger.js';
import { EMOTES, FREE_WORDS, type Emote, type EmoteGame, type MatchEmote } from '../../modules/emotes/emotes.constants.js';
import { botEmoteFor, botToxicOf, claimBotWord, toxicOnSale, type BotEmoteEvent } from '../../modules/emotes/bot-emotes.js';
import { boughtEmotes, emoteDue, firstTimeSaid } from '../../modules/emotes/emotes.service.js';
import { rankRepo } from '../../modules/rank/rank.repo.js';
import type { QuizballServer, QuizballSocket } from '../socket-server.js';

/** The ranked matches with emotes besides the Auction, which has its own (auction2:react): Kickoff and Tic Tac Toe. */
export type EmoteSource = 'room' | 'grid';
type Asked = { source: EmoteSource; matchId: string };

const KEEP_MS = 10 * 60_000;
const isGame = (key: string): key is EmoteGame => Object.hasOwn(FREE_WORDS, key);
/** A table's seats never change; what a player has bought may, so that is read again after a while. */
const tables = new Map<string, { at: number; game: EmoteGame; contest: string; seats: string[]; bots: string[] }>();
const owned = new Map<string, { at: number; emotes: Emote[] }>();
/** Matches outside the ranks, where nobody sends anything: a computer player does not ask about one again at every turn. */
const unranked = new Map<string, { at: number }>();
const OWNED_MS = 60_000;
/** A player opening a match is told what he has now: the pack may have been bought a moment ago. */
const FRESH_MS = 5_000;
/** How long after the end two players still talk on the result screen. */
const RESULT_SECONDS = 180;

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
  const entry = { at: now, game: table.game_key, contest: source === 'grid' ? await rankRepo.gridContest(matchId) : matchId, seats: table.seats.map((seat) => seat.userId), bots: table.seats.filter((seat) => seat.kind === 'bot').map((seat) => seat.userId) };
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

/** One shape, down to the order of its fields, whoever sends it. */
const shownAs = ({ source, matchId }: Asked, kind: MatchEmote, userId: string, now: number) => ({ source, matchId, kind, userId, at: new Date(now).toISOString() });
/** Said about a turn: the board may have been won since, and then it has no place any more. */
const aboutASquare: readonly BotEmoteEvent[] = ['squareTaken', 'rivalMissed', 'rivalTookSquare'];
const notSaid = (asked: Asked, error: unknown) => logger.warn({ err: error, source: asked.source, matchId: asked.matchId }, 'A computer player could not send an emote');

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
      // Not to somebody who has long gone on to something else.
      if (!(await rankRepo.tableIsLive(data.source, data.matchId, RESULT_SECONDS).catch(() => true))) return;
      const shown = shownAs(data, data.kind, userId, now);
      for (const seat of table.seats) io.to(`user:${seat}`).emit('match:emote', shown);
      const bot = table.bots.find((seat) => seat !== userId);
      if (bot) await this.botSays(io, data, bot, 'answer');
    } catch (error) {
      logger.warn({ err: error, source: data.source, matchId: data.matchId }, 'An emote could not be sent');
    }
  },

  /**
   * A computer player's word about what has just happened, if it has one, a moment later. Never fails or holds up a
   * match. `still`: asked just before it is shown, for a word that is only true while the moment lasts.
   */
  async botSays(io: QuizballServer, asked: Asked, botUserId: string, event: BotEmoteEvent, still?: () => Promise<boolean>): Promise<void> {
    try {
      const now = Date.now();
      const key = `${asked.source}:${asked.matchId}`;
      if (now - (unranked.get(key)?.at ?? -Infinity) < KEEP_MS) return;
      const table = await tableOf(asked, now);
      if (!table) keep(unranked, key, { at: now });
      if (!table?.bots.includes(botUserId)) return;
      const says = botEmoteFor({ event, game: table.game, toxic: botToxicOf(botUserId, await toxicOnSale()) });
      if (!says) return;
      const show = async () => {
        if (still && !(await still())) return;
        // Nothing about a match long over (a page can still send to it, a result can be delivered days late), nor about an earlier board.
        if (!(await rankRepo.tableIsLive(asked.source, asked.matchId, aboutASquare.includes(event) ? 0 : undefined))) return;
        const free: readonly MatchEmote[] = FREE_WORDS[table.game];
        const kinds = (await toxicOnSale()) ? says.kinds : says.kinds.filter((kind) => free.includes(kind));
        const kind = await claimBotWord(table.contest, botUserId, kinds, { once: event === 'won' || event === 'lost' ? 'result' : event === 'start' ? 'start' : undefined });
        if (!kind) return;
        const shown = shownAs(asked, kind, botUserId, Date.now());
        for (const seat of table.seats) if (seat !== botUserId) io.to(`user:${seat}`).emit('match:emote', shown);
      };
      setTimeout(() => void show().catch((error: unknown) => notSaid(asked, error)), says.delayMs).unref?.();
    } catch (error) {
      notSaid(asked, error);
    }
  },

  /** For tests. */
  forget(): void { tables.clear(); owned.clear(); unranked.clear(); },
};
