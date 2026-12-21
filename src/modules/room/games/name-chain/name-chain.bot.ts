import type { BotPolicy } from '../../kit/with-bots.js';
import { withBots } from '../../kit/with-bots.js';
import type { RoomEngine } from '../../room.engine.js';
import { judge } from './name-chain.core.js';
import { judgingFor, ROUNDS_TO_WIN, TURN_MS, type NameChainCommand, type NameChainContent, type NameChainState } from './name-chain.engine.js';
import { nameChainRoomEngine } from './name-chain.room.js';

/**
 * A computer seat for the footballer name chain. On its turn it either comes up with a footballer on the letter (a
 * well-known one more often than an obscure one) or does not, and the clock takes the turn, as it does for a person.
 * Set against people's duels in real rooms (production aggregates, 120 days to 2026-11-30, about 10,900 rounds: 4.2
 * accepted names per round, i.e. a turn is answered about 81% of the time): a seat of strength 0.5 answers like that.
 */
export const NAME_CHAIN_BOT_MODEL = 'name-chain-bot-v1';
export const NAME_CHAIN_BOT_DEFAULT_SKILL = 0.5;
const THINK_MIN_MS = 2_000;
const THINK_MAX_MS = 7_500;
const PEOPLE_MISS = 0.19;
/** The chance the seat has no name for the letter. */
export const noNameChance = (skill: number): number => Math.min(0.6, PEOPLE_MISS * 2 ** ((0.5 - Math.min(1, Math.max(0, skill))) * 2.5));

const nameChainBotPolicy: BotPolicy<NameChainState, NameChainContent, NameChainCommand> = {
  decisionKey: (state, seat) => (state.phase === 'turn' && state.turn === seat ? `turn:${state.epoch}` : null),
  decide(state, content, _seat, rand, skill) {
    // (The think time is drawn first and never depends on the name.)
    const [speed, roll, at] = [rand(), rand(), rand()];
    if (roll < noNameChance(skill ?? NAME_CHAIN_BOT_DEFAULT_SKILL) || state.attempts > 0) return null;
    const universe = judgingFor(state, content);
    const used = new Set(state.used);
    const open = universe.starting(state.letter).filter((pid) => !used.has(pid))
      .map((pid) => ({ pid, fame: universe.player(pid)?.fame ?? 0 })).sort((a, b) => b.fame - a.fame || (a.pid < b.pid ? -1 : 1)).slice(0, 60);
    // The better known come to mind first; the first one the judge takes as typed is said.
    const from = Math.floor(at * at * open.length);
    for (let i = 0; i < Math.min(open.length, 8); i += 1) {
      const name = universe.player(open[(from + i) % open.length].pid)?.name;
      if (name && judge(universe, used, state.letter, name.slice(0, 60)).verdict === 'ok') {
        const thinkMs = Math.min(TURN_MS - 1_200, THINK_MIN_MS + Math.floor(speed * (THINK_MAX_MS - THINK_MIN_MS)));
        return { thinkMs, command: { type: 'answer', epoch: state.epoch, attempt: state.attempts, text: name.slice(0, 60) } };
      }
    }
    return null;
  },
};

const bump = (list: number[] | undefined, seat: number, by: number): number[] | undefined => list?.map((n, i) => (i === seat ? n + by : n));

/** The friend room's engine with the ranked table's turn counters (the rules are untouched). */
const rankedNameChainEngine: RoomEngine<NameChainContent, NameChainState, NameChainCommand, null> = {
  ...nameChainRoomEngine,
  // Places only: the rated outcome reads a seat's points as "it scored", and a round can be won without naming anyone.
  standings: (state) => nameChainRoomEngine.standings(state).map((row) => ({ ...row, points: 0 })),
  start(seats, content, nowMs, context) {
    const state = nameChainRoomEngine.start(seats, content, nowMs, context);
    return { ...state, had: state.status.map(() => 0), tried: state.status.map(() => 0) };
  },
  tick(state, content, nowMs) {
    const next = nameChainRoomEngine.tick(state, content, nowMs);
    // The clock took the turn: one the seat had and did not answer (text the judge refused is not an answer: typing
    // anything and waiting must not count as playing).
    if (next === state || state.phase !== 'turn') return next;
    return { ...next, had: bump(state.had, state.turn, 1) };
  },
  apply(state, content, seat, command, nowMs) {
    const applied = nameChainRoomEngine.apply(state, content, seat, command, nowMs);
    if (applied.error || applied.state === state) return applied;
    // The turn ended (a name taken, or a pass): counted once; a refused name leaves the turn open.
    if (applied.state.epoch === state.epoch && applied.state.phase === state.phase) return applied;
    const named = applied.state.answers[seat] > state.answers[seat];
    return { state: { ...applied.state, had: bump(state.had, seat, 1), tried: bump(state.tried, seat, named ? 1 : 0) } };
  },
  forfeited: (state) => state.quit,
  participation: (state) => state.status.map((_, seat) => ({
    attempted: state.tried?.[seat] ?? 0, total: state.had ? state.had[seat] : null,
    // An accepted name of its own (a round point can come from the other seat's blank turn).
    scored: state.answers[seat] > 0,
  })),
  /**
   * Rounds that ended with a winner; a seat that stayed and had already won two has played a match whatever the count
   * (a quitter can never deny a 2–0 leader's coins: the same rule in every first-to-three game).
   */
  unitsPlayed: (state) => (state.points.some((p, seat) => !state.quit[seat] && p >= ROUNDS_TO_WIN - 1) ? Math.max(ROUNDS_TO_WIN, state.roundsWon) : state.roundsWon),
};

/** Version 2 because its stored state wraps the game's (`game`, `bots`); friend rooms keep version 1. */
export const NAME_CHAIN_ONLINE_VERSION = 2;
export const nameChainOnlineEngine = { ...withBots(rankedNameChainEngine, nameChainBotPolicy), version: NAME_CHAIN_ONLINE_VERSION };
