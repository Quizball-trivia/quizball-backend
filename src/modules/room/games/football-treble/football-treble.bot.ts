import type { RoomSeatStatus } from '../../room.engine.js';
import { withBots, type BotPolicy, type WithBotsState } from '../../kit/with-bots.js';
import { botMove } from './engine/board.bots.js';
import { canAct, indexPack, type Action, type BoardPack, type PackIndex } from './engine/board.rules.js';
import { trebleRoomEngine, type TrebleCommand, type TrebleContent, type TrebleState } from './football-treble.room.js';

/**
 * Computer seats for Football Treble's online table: the local game's "smart" bot, playing one move at a time like a
 * person, after the die, the walk and the cards on screen (the window's `opensAt`), with a person's thinking time.
 */
export const TREBLE_BOT_MODEL = 'treble-bot-v1';
export const TREBLE_BOT_DEFAULT_SKILL = 0.6;

const indexCache = new WeakMap<BoardPack, PackIndex>();
const idxOf = (pack: BoardPack): PackIndex => {
  let idx = indexCache.get(pack);
  if (!idx) { idx = indexPack(pack); indexCache.set(pack, idx); }
  return idx;
};

/** Thinking time per move (ms): rolling is quick, a question takes reading, a signing a look at the offers. */
function thinkMs(command: Action, rand: () => number): number {
  const span = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo));
  switch (command.k) {
    case 'roll': return span(1_200, 2_600);
    case 'answer': return span(3_000, 8_000);
    case 'guess': return span(2_500, 6_000);
    case 'buy': return span(2_000, 4_500);
    default: return span(1_500, 3_500);
  }
}

export const trebleBotPolicy: BotPolicy<TrebleState, TrebleContent, TrebleCommand> = {
  // One plan per window; a list card adds the seat's guess count, so each typed guess is its own decision. A seat
  // leaving changes a pick's rivals and a signing's offers without a new window: only those are decided again.
  decisionKey(state, seat) {
    const g = state.game;
    if (!canAct(g, seat)) return null;
    const p = g.phase;
    const guesses = (p.k === 'challenge' || p.k === 'scout') && p.lists ? p.lists[seat]?.tried.length ?? 0 : 0;
    const choices = p.k === 'pick' ? g.seats.map((x) => (x.left ? 1 : 0)).join('') : p.k === 'buy' ? String(p.offers.length) : '';
    return `${g.window}:${guesses}:${choices}`;
  },

  decide(state, content, seat, rand, skill) {
    const g = state.game;
    const move = botMove(g, idxOf(content.pack), seat, skill ?? TREBLE_BOT_DEFAULT_SKILL, rand, 'smart');
    if (!move) return null;
    return { thinkMs: thinkMs(move, rand), command: { ...move, window: g.window } as TrebleCommand };
  },

  earliest: (state) => state.game.opensAt,
};

/** Every person at the table has left (or been sat out by the board): nobody is playing for real any more. */
export function onlyBotsPlaying(game: TrebleState['game'], status: readonly RoomSeatStatus[], isBot: readonly boolean[]): boolean {
  return isBot.some(Boolean) && game.seats.every((s, seat) => isBot[seat] || s.left || status[seat] === 'withdrawn');
}

/**
 * The online table: the same rules with computer seats decided inside the engine. Version 2 because its stored state
 * wraps the game's (`game`, `bots`); friend rooms play version 1. A table where only computer seats are left is
 * cancelled (nobody is paid, and bots never play a table out among themselves).
 */
export const TREBLE_ONLINE_VERSION = 2;
const wrapped = withBots(trebleRoomEngine, trebleBotPolicy);
export const trebleOnlineEngine = {
  ...wrapped,
  version: TREBLE_ONLINE_VERSION,
  terminal: (state: WithBotsState<TrebleState, TrebleCommand>) =>
    onlyBotsPlaying(state.game.game, state.game.status, state.bots.isBot) ? 'cancelled' as const : wrapped.terminal(state),
};
