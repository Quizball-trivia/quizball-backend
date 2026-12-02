import { MD_ROUNDS, MD_TIERS, MD_WINDOW_MS, minutoDuelEngine, type MinutoCommand, type MinutoDuelContent, type MinutoDuelState } from '../../../duel/engines/minuto.engine.js';
import { MAX_MINUTE, MIN_MINUTE, minuteValue } from '../../../minuto/minuto.goal.js';
import type { BotPolicy } from '../../kit/with-bots.js';
import { withBots } from '../../kit/with-bots.js';
import { duelAsRoom, type DuelRoomState } from '../../kit/duel-as-room.js';

/**
 * "What Minute?" as a ranked 1v1 table: the friend duel's rules (src/modules/duel/engines/minuto.engine.ts) on the room
 * runtime through `duelAsRoom`, with a computer seat. Ten goals, a 30 s window each, exact 3 points, else the closer
 * guess 1; three goals in a row without a guess forfeit. Content comes from the duel pool (the room's own picker keeps
 * each player off goals they met in their last 40 ranked matches while the pool allows it).
 */
type State = DuelRoomState<MinutoDuelState>;
const WANTED = MD_TIERS.reduce<Record<string, number>>((n, tier) => ({ ...n, [tier]: (n[tier] ?? 0) + 1 }), {});

const minutoRanked = duelAsRoom<MinutoDuelContent, MinutoDuelState, MinutoCommand>(minutoDuelEngine, {
  async deal(pick) {
    const items = await pick(WANTED);
    const byTier = new Map<string, typeof items>();
    for (const item of items) byTier.set(item.difficulty, [...(byTier.get(item.difficulty) ?? []), item]);
    const dealt = MD_TIERS.map((tier) => byTier.get(tier)?.shift());
    if (dealt.some((item) => !item)) return null;
    return { itemIds: dealt.map((item) => item!.item_id), content: { rounds: dealt.map((item) => item!.payload) } };
  },
  unitsPlayed: (s) => s.results.length,
  decided: (s) => s.phase === 'over' || (s.phase === 'reveal' && s.r >= MD_ROUNDS - 1),
  participation: (s) => [0, 1].map((seat) => ({
    attempted: s.results.filter((r) => r.guesses[seat] !== null).length, total: s.results.length, scored: s.scores[seat] > 0,
  })),
});

/**
 * The computer seat: one guess per goal, off by a number of minutes that shrinks with its strength, and typed as people
 * type (often a round minute). Set against people's solo daily results (production aggregates, 60 days to 2026-11-30,
 * about 126,500 guesses: exact in 5%, within 2 minutes in 15%, within 5 in 25%; off by 5 / 15 / 31 minutes at the
 * quartiles; a quarter of guesses are multiples of five): a seat of strength 0.5 guesses like that.
 */
export const MINUTO_BOT_MODEL = 'minuto-bot-v1';
export const MINUTO_BOT_DEFAULT_SKILL = 0.5;
const THINK_MIN_MS = 4_000;
const THINK_MAX_MS = 20_000;
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
/** The middle of the seat's error in minutes: 15 at strength 0.5, halving every third of the scale. */
export const medianMinutesOff = (skill: number): number => 15 * 2 ** ((0.5 - clamp01(skill)) * 3);
export const exactMinuteChance = (skill: number): number => 0.02 + 0.06 * clamp01(skill);

export function minuteGuess(real: number, skill: number, rand: () => number): number {
  const [kind, u, side, round] = [rand(), rand(), rand(), rand()];
  if (kind < exactMinuteChance(skill)) return real;
  const off = Math.max(1, Math.round(medianMinutesOff(skill) * (Math.max(1e-6, u) / Math.max(1e-6, 1 - u)) ** 0.75));
  let guess = side < 0.5 ? real + off : real - off;
  // Out of the match: mirrored back in (nobody types minute 0 or 140).
  if (guess < MIN_MINUTE) guess = real + off;
  if (guess > 95 && real <= 95) guess = Math.max(MIN_MINUTE, real - off);
  guess = Math.min(MAX_MINUTE, Math.max(MIN_MINUTE, guess));
  // People often type a round minute.
  if (round < 0.2) guess = Math.min(MAX_MINUTE, Math.max(5, Math.round(guess / 5) * 5));
  return guess;
}

const minutoBotPolicy: BotPolicy<State, MinutoDuelContent, MinutoCommand> = {
  decisionKey: (state, seat) => (state.ended === null && state.inner.phase === 'guess' && state.inner.guesses[seat] === null ? `guess:${state.inner.r}` : null),
  decide(state, content, _seat, rand, skill) {
    // (The think time is drawn first and never depends on how close the guess is.)
    const speed = rand();
    const goal = content.rounds[state.inner.r];
    if (!goal) return null;
    const minute = minuteGuess(minuteValue(goal.minute), skill ?? MINUTO_BOT_DEFAULT_SKILL, rand);
    const thinkMs = Math.min(MD_WINDOW_MS - 2_000, THINK_MIN_MS + Math.floor(speed * (THINK_MAX_MS - THINK_MIN_MS)));
    return { thinkMs, command: { type: 'guess', round: state.inner.r, minute } };
  },
};

/** The only engine of the room game `minuto` (it has no friend-room version: friend matches are duels). */
export const MINUTO_ONLINE_VERSION = 1;
export const minutoOnlineEngine = { ...withBots(minutoRanked, minutoBotPolicy), version: MINUTO_ONLINE_VERSION };
