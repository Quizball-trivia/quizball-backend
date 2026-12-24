import type { BotPolicy } from '../../kit/with-bots.js';
import { withBots } from '../../kit/with-bots.js';
import type { RoomEngine } from '../../room.engine.js';
import type { AproximadoContent, AproximadoItem, RoomCommand } from '../../room.types.js';
import { guessNumber } from '../zone-match/zone-match.knowledge.js';
import { validGuess, type EngineState } from './aproximado.engine.js';
import { MAX_GUESS, ROUND_MS, ROUNDS } from './aproximado.rules.js';
import { aproximadoRoomEngine } from './aproximado.room.js';

/**
 * A computer seat for Closest Wins (Stat Sniper rooms). It guesses each question once: now and then exactly right, now
 * and then wildly off, otherwise off by a share of the real value that shrinks with its strength; and, as people do,
 * in a round figure. The spread is set against people's guesses in real rooms (production aggregates, 90 days to
 * 2026-11-30, about 191,000 guesses: off by 5% / 25% / 57% of the value at the quartiles, exact in 5%, 100% or more off
 * in 11%, no guess in 3%): a seat of strength 0.5 guesses like that.
 */
export const APROXIMADO_BOT_MODEL = 'aproximado-bot-v1';
export const APROXIMADO_BOT_DEFAULT_SKILL = 0.5;
const THINK_MIN_MS = 4_000;
const THINK_MAX_MS = 15_000;
const NO_GUESS_CHANCE = 0.03;

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
/** The middle of the seat's ordinary error, as a share of the value: 23% at strength 0.5, halving every third of the scale. */
export const medianError = (skill: number): number => 0.23 * 2 ** ((0.5 - clamp01(skill)) * 3);
export const exactChance = (skill: number): number => 0.02 + 0.06 * clamp01(skill);
export const wildChance = (skill: number): number => 0.18 - 0.14 * clamp01(skill);

/** A figure a person would type: two significant digits, never finer than the question allows. */
function rounded(value: number, precision: number): number {
  if (value <= 0) return 0;
  const magnitude = 10 ** (Math.floor(Math.log10(value)) - 1);
  const step = Math.max(magnitude, 10 ** -precision);
  return Number((Math.round(value / step) * step).toFixed(precision));
}

/** The seat's guess for a question worth `value`. Pure; `rand` is the seat's own stream. */
export function guessFor(value: number, precision: number, skill: number, rand: () => number): number {
  const [kind, u, side] = [rand(), rand(), rand()];
  if (kind < exactChance(skill)) return Number(value.toFixed(precision));
  let guess: number;
  if (kind < exactChance(skill) + wildChance(skill)) {
    // Wildly off: a multiple of the real figure, or a small part of it.
    guess = side < 0.6 ? value * (2 + u * 2.5) : value * (0.05 + u * 0.25);
  } else {
    // Log-logistic around the median error, capped just short of "wild".
    const share = Math.min(0.95, medianError(skill) * (Math.max(1e-6, u) / Math.max(1e-6, 1 - u)) ** 0.56);
    guess = side < 0.5 ? value * (1 + share) : value * (1 - share);
  }
  const typed = Math.min(MAX_GUESS, Math.max(0, rounded(guess, precision)));
  return validGuess(typed, precision) ? typed : Number(Math.min(MAX_GUESS, Math.max(0, guess)).toFixed(precision));
}

/**
 * Numbers everybody knows the size of: nobody types 142 cm for a footballer or 1517 for a year. People are off by 2% of a
 * height in the middle (production, four days to 2026-12-24, 1,296 guesses); how far off a year or a season's points
 * they are, Kick Off knows (guessNumber).
 */
const KNOWN_SIZE: ReadonlySet<AproximadoItem['kind']> = new Set(['height', 'year', 'points', 'age']);

/** The seat's guess for this question: by what it asks, where that says more than the number. */
export function guessAt(q: Pick<AproximadoItem, 'kind' | 'value' | 'precision' | 'prompt' | 'unit'>, skill: number, rand: () => number): number {
  if (!KNOWN_SIZE.has(q.kind)) return guessFor(q.value, q.precision, skill, rand);
  const typed = guessNumber({ value: q.value, step: 10 ** -q.precision, prompt: q.prompt, unit: q.unit }, undefined, 1.7 - 1.4 * clamp01(skill), rand);
  return validGuess(typed, q.precision) ? typed : guessFor(q.value, q.precision, skill, rand);
}

const aproximadoBotPolicy: BotPolicy<EngineState, AproximadoContent, RoomCommand> = {
  decisionKey: (state, seat) => (state.phase === 'guess' && state.guesses[seat] === null ? `guess:${state.round}` : null),

  decide(state, content, seat, rand, skill) {
    const [speed, skip] = [rand(), rand()];
    const q = content.questions[state.round];
    // A round left without a guess now and then, never two in a row: two make a seat idle, and an idle seat is not
    // waited for (a quick opponent would then close every round before it could guess again).
    if (!q || (skip < NO_GUESS_CHANCE && state.missed[seat] === 0)) return null;
    const value = guessAt(q, skill ?? APROXIMADO_BOT_DEFAULT_SKILL, rand);
    if (!validGuess(value, q.precision)) return null;
    // (A seat that just missed a round answers early, so it cannot slide into idle behind a fast opponent.)
    const thinkMs = state.missed[seat] > 0 ? 1_200 + Math.floor(speed * 1_500) : Math.min(ROUND_MS - 1_500, THINK_MIN_MS + Math.floor(speed * (THINK_MAX_MS - THINK_MIN_MS)));
    return { thinkMs, command: { type: 'guess', round: state.round, value } };
  },
};

const guessedIn = (state: EngineState, seat: number): number => state.results.filter((r) => r.entries[seat]?.guess != null).length;

/** The friend room's engine with what a ranked table reports for the payout (the rules file is a shared copy: untouched). */
const rankedAproximadoEngine: RoomEngine<AproximadoContent, EngineState, RoomCommand> = {
  ...aproximadoRoomEngine,
  // Every revealed round was the seat's to guess; a point (closest or exact) is a score.
  participation: (state) => state.status.map((_, seat) => ({
    attempted: guessedIn(state, seat), total: state.results.length,
    scored: state.results.some((r) => (r.entries[seat]?.points ?? 0) > 0),
  })),
  /** Rounds revealed. */
  unitsPlayed: (state) => Math.min(ROUNDS, state.results.length),
};

/** Version 2 because its stored state wraps the game's (`game`, `bots`); friend rooms keep version 1. */
export const APROXIMADO_ONLINE_VERSION = 2;
export const aproximadoOnlineEngine = { ...withBots(rankedAproximadoEngine, aproximadoBotPolicy), version: APROXIMADO_ONLINE_VERSION };
