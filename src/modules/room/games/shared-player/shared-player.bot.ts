import type { BotPolicy } from '../../kit/with-bots.js';
import { withBots } from '../../kit/with-bots.js';
import { judgingOf, RACE_MS, TIE_MS, withRoundCounters, WRONG_LOCK_MS, type SharedPlayerCommand, type SharedPlayerContent, type SharedPlayerState } from './shared-player.engine.js';
import { SHARED_PLAYER_PACK_WANTED, sharedPlayerRoomEngine } from './shared-player.room.js';

/**
 * A computer seat for "Played for both". In a race it either comes up with one of the pair's footballers after a think
 * time that shortens with its strength, names a real footballer who is wrong for this pair, or says nothing. After a
 * wrong name it may try once more, later in the same race. Its answer goes through the same judge, the same lock after
 * a wrong name and the same tie window as a player's.
 */
export const SHARED_PLAYER_BOT_MODEL = 'shared-player-bot-v1';
export const SHARED_PLAYER_BOT_DEFAULT_SKILL = 0.5;
const THINK_MIN_MS = 2_200;
const THINK_MAX_MS = 9_500;
/** Nothing is sent this close to the end of the race: a person does not type a name in the last instant. */
const LAST_MOMENT_MS = 350;
/** A bot tries at most this many names in one race. */
const MAX_TRIES = 2;

/**
 * The chance that the first name the bot comes up with is right: from its strength, the pair's place in the match and
 * how many footballers fit. Set against people's solo daily results (production aggregates, 60 days to 2026-11-30,
 * about 3,700 runs: 3.7 of 10 pairs found on average).
 */
export function sharedPlayerHitChance(skill: number, round: number, accepted: number): number {
  const s = Math.min(1, Math.max(0, skill));
  const base = 0.06 + 0.6 * s;
  // The match opens with the easy pairs.
  const tier = round < SHARED_PLAYER_PACK_WANTED.easy ? 1.1 : 0.85;
  // A pair with many shared footballers is easier for anyone.
  const breadth = 0.8 + 0.2 * Math.min(1, accepted / 25);
  return Math.min(0.95, Math.max(0.05, base * tier * breadth));
}

/** When the open race began (the tie window after a first answer keeps no trace of it, so nothing is planned there). */
const raceStart = (state: SharedPlayerState): number => state.deadline - RACE_MS;

export const sharedPlayerBotPolicy: BotPolicy<SharedPlayerState, SharedPlayerContent, SharedPlayerCommand> = {
  // One plan per attempt of a round: a wrong name moves the attempt on and the bot may think again. The phase is in
  // the key so that a plan made for the open race is dropped, not pulled into the short tie window.
  decisionKey: (state, seat) => ((state.phase === 'race' || state.phase === 'settle') && state.hits[seat] === null && state.status[seat] !== 'withdrawn'
    ? `${state.phase}:${state.round}:${state.attempts[seat]}` : null),

  earliest: (state, seat) => state.lockedUntil[seat],

  decide(state, content, seat, rand, skill) {
    // (Every draw is taken whatever the branch, so the stream moves the same way for the same decision.)
    const [roll, speed, pickAt, wrongRoll, wrongAt] = [rand(), rand(), rand(), rand(), rand()];
    if (state.phase !== 'race' || state.attempts[seat] >= MAX_TRIES) return null;
    const pair = content.pack.pairs[state.round];
    const universe = judgingOf(state, content);
    const s = Math.min(1, Math.max(0, skill ?? SHARED_PLAYER_BOT_DEFAULT_SKILL));
    const retry = state.attempts[seat] > 0;
    // The first name: somewhere in the race, sooner for a stronger bot. A second one: a few seconds after the lock.
    const from = retry ? state.lockedUntil[seat] : raceStart(state);
    const thinkMs = retry
      ? 1_400 + Math.floor(speed * 3_000)
      : THINK_MIN_MS + Math.floor(Math.pow(speed, 0.6 + s) * (THINK_MAX_MS - THINK_MIN_MS) * (1.15 - 0.4 * s));
    if (from + thinkMs > raceStart(state) + RACE_MS - Math.max(LAST_MOMENT_MS, TIE_MS)) return null;
    const say = (pid: string) => {
      const name = universe.player(pid)?.name;
      return name ? { thinkMs, command: { type: 'answer' as const, round: state.round, attempt: state.attempts[seat], text: name.slice(0, 60) } } : null;
    };
    const chance = sharedPlayerHitChance(s, state.round, pair.accepted.length) * (retry ? 0.6 : 1);
    if (roll < chance) {
      // The reviewed, best-known footballers come first in the list: the pick leans towards them.
      const known = pair.accepted.slice(0, Math.max(3, Math.min(pair.accepted.length, pair.examples || 6)));
      const pid = known[Math.min(known.length - 1, Math.floor(pickAt * pickAt * known.length))];
      // Typed as the name reads: it must be this footballer the judge hears.
      const planned = say(pid);
      if (planned && universe.pickAmong(planned.command.text, pair.accepted) !== null) return planned;
      return null;
    }
    // A miss: sometimes a real footballer who did not play for both (one of another pair of this match), else silence.
    if (wrongRoll < 0.5) {
      const others = content.pack.pairs.filter((_, i) => i !== state.round).flatMap((p) => p.accepted.slice(0, 4));
      const pid = others[Math.floor(wrongAt * others.length)];
      const planned = pid ? say(pid) : null;
      if (planned && universe.pickAmong(planned.command.text, pair.accepted) === null) return planned;
    }
    return null;
  },
};

/**
 * "Played for both" for the online queue: the same rules with computer seats decided inside the engine and the ranked
 * round counters on. Version 2 because its stored state wraps the game's (`game`, `bots`); friend rooms keep version 1.
 */
export const SHARED_PLAYER_ONLINE_VERSION = 2;
export const sharedPlayerOnlineEngine = {
  ...withBots({ ...sharedPlayerRoomEngine, start: (seats, content, nowMs, context) => withRoundCounters(sharedPlayerRoomEngine.start(seats, content, nowMs, context)) }, sharedPlayerBotPolicy),
  version: SHARED_PLAYER_ONLINE_VERSION,
};
/** The wrong-answer lock, re-exported for the simulation. */
export { WRONG_LOCK_MS };
