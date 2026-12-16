import { withBots, type BotPolicy } from '../../kit/with-bots.js';
import type { RoomEngine } from '../../room.engine.js';
import { rankedSeatsChanged } from '../claim-duel/claim-duel.js';
import { CD_LISTS, claim, type CountdownCommand, type CountdownContent, type CountdownState } from './countdown.engine.js';
import { countdownRoomEngine } from './countdown.room.js';

/**
 * A computer seat for Countdown: it names one answer after another, slower as the list goes on, in an order of its own.
 * Set against people's daily Countdown scores (production aggregates, 60 days to 2026-12-16, about 1,700 runs: half name
 * six or fewer over two 30-second lists, one in ten names twelve): a seat of strength 0.5 names about as many.
 */
export const COUNTDOWN_BOT_MODEL = 'countdown-bot-v1';
export const COUNTDOWN_BOT_DEFAULT_SKILL = 0.5;
const FIRST_MS = 5_000;
const GAP_MS = 8_000;
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
/** The average wait before the seat's next answer, with `named` of them given on a list of `size`. */
export const gapMs = (skill: number, named: number, size: number): number =>
  ((named === 0 ? FIRST_MS : GAP_MS + named * 900) * Math.min(1.6, Math.max(0.75, Math.sqrt(12 / size)))) / 2 ** ((clamp01(skill) - 0.5) * 2.4);

/** A computer seat's move: the answers in the order it would think of them; the first one still free is named. */
type Move = CountdownCommand & { order?: number[] };

const policy: BotPolicy<CountdownState, CountdownContent, CountdownCommand> = {
  decisionKey: (s, seat) => (s.phase === 'list' ? `list:${s.list}:${s.claims[s.list].filter((c) => c.seat === seat).length}` : null),
  decide(s, content, seat, rand, skill) {
    const list = content.lists[s.list];
    const named = s.claims[s.list].filter((c) => c.seat === seat).length;
    const thinkMs = Math.round(gapMs(skill ?? COUNTDOWN_BOT_DEFAULT_SKILL, named, list.answers.length) * (0.5 + rand()));
    // Out of time for another: nothing more on this list (a planned move is otherwise pulled in before the clock ends).
    if (s.since[seat] + thinkMs >= s.deadline - 500) return null;
    const order = list.answers.map((_, i) => i);
    for (let i = order.length - 1; i > 0; i -= 1) { const j = Math.floor(rand() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
    const move: Move = { type: 'name', list: s.list, n: named, text: '-', order };
    return { thinkMs, command: move };
  },
};

const ranked: RoomEngine<CountdownContent, CountdownState, CountdownCommand, null> = {
  ...countdownRoomEngine,
  seatsChanged: rankedSeatsChanged<CountdownContent, 'intro' | 'list' | 'reveal', CountdownState, CountdownCommand>(countdownRoomEngine, (s) => s.phase === 'reveal' && s.list + 1 >= CD_LISTS),
  apply(state, content, seat, command, nowMs) {
    const { order } = command as Move;
    if (!order) return countdownRoomEngine.apply(state, content, seat, command, nowMs);
    const free = state.phase === 'list' && command.list === state.list ? order.find((answer) => !state.claims[state.list].some((c) => c.answer === answer)) : undefined;
    return free === undefined ? { state, error: 'not_open' } : claim(state, seat, free, nowMs);
  },
  // A list counts as attempted when the seat took an answer on it (a refused name is never stored).
  participation: (state) => state.status.map((_, seat) => {
    const closed = state.claims.slice(0, state.phase === 'list' ? state.list : undefined);
    const attempted = closed.filter((list) => list.some((c) => c.seat === seat)).length;
    return { attempted, total: closed.length, scored: attempted > 0 };
  }),
  /** Lists closed. */
  unitsPlayed: (state) => (state.phase === 'list' ? state.list : state.claims.length),
};

/** Version 2: the stored state wraps the game's (`game`, `bots`); friend rooms keep version 1. */
export const COUNTDOWN_ONLINE_VERSION = 2;
export const countdownOnlineEngine = { ...withBots(ranked, policy), version: COUNTDOWN_ONLINE_VERSION };
