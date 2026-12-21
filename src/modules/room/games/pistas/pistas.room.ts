import { PD_ROUNDS, PD_WINDOW_MS, pistasDecided, pistasDuelEngine, type PistasCommand, type PistasDuelContent, type PistasDuelState } from '../../../duel/engines/pistas.engine.js';
import { seededRng } from '../../../duel/duel.rng.js';
import type { BotPolicy } from '../../kit/with-bots.js';
import { withBots } from '../../kit/with-bots.js';
import { duelAsRoom, type DuelRoomState } from '../../kit/duel-as-room.js';

/**
 * Clues as a ranked 1v1 table: the friend duel's rules (src/modules/duel/engines/pistas.engine.ts) on the room runtime
 * through `duelAsRoom`, with a computer seat. Ten hidden footballers; clues open one at a time for both seats; a seat
 * may guess (a wrong guess locks it out of the round) or ask for the next clue; an earlier clue is worth more. Three
 * whole windows without any action forfeit.
 */
type State = DuelRoomState<PistasDuelState>;
/** The friend duel's own order of difficulties. */
const TIERS = ['easy', 'medium', 'hard', 'medium', 'easy', 'medium', 'hard', 'medium', 'easy', 'hard'] as const;
const WANTED = TIERS.reduce<Record<string, number>>((n, tier) => ({ ...n, [tier]: (n[tier] ?? 0) + 1 }), {});
/** counts[0] = rounds each seat had a real chance in; counts[1] = rounds each seat guessed in; counts[2] = 1 while the seat has guessed in the open round. */
const HAD = 0;
const TRIED = 1;

/** A round settled this early was over before the other seat could read anything. */
const FAIR_FROM_CLUE = 2;

const pistasRanked = duelAsRoom<PistasDuelContent, PistasDuelState, PistasCommand>(pistasDuelEngine, {
  async deal(pick) {
    const items = await pick(WANTED);
    const byTier = new Map<string, typeof items>();
    for (const item of items) byTier.set(item.difficulty, [...(byTier.get(item.difficulty) ?? []), item]);
    const dealt = TIERS.map((tier) => byTier.get(tier)?.shift());
    if (dealt.some((item) => !item)) return null;
    return { itemIds: dealt.map((item) => item!.item_id), content: { rounds: dealt.map((item) => item!.payload) } };
  },
  unitsPlayed: (s) => s.results.length,
  decided: (s) => s.phase === 'over' || (s.phase === 'reveal' && (s.r >= PD_ROUNDS - 1 || pistasDecided(s))),
  counts: () => [[0, 0], [0, 0], [0, 0]],
  count(before, after, counts) {
    let [had, tried, now] = counts.map((row) => row.slice());
    // A guess (right, or wrong: the seat is locked out) is the round's one real act; a pass is not.
    for (const seat of [0, 1]) {
      const guessed = (after.seats[seat].locked && !before.seats[seat].locked) || (after.results.length > before.results.length && after.results[after.results.length - 1].winner === seat);
      if (guessed && now[seat] === 0) { now[seat] = 1; tried[seat] += 1; }
    }
    if (after.results.length > before.results.length) {
      const settled = after.results[after.results.length - 1];
      // The round counts for a seat that guessed in it, or that had clues to read before it ended.
      had = had.map((n, seat) => n + (now[seat] === 1 || settled.clue >= FAIR_FROM_CLUE ? 1 : 0));
      now = [0, 0];
    }
    return [had, tried, now];
  },
  // A seat that scored is not charged for rounds it had no guess for (not knowing the footballer is the game); a seat
  // without a point answers for every round it had a chance in. Asking for the next clue is never a turn played.
  participation: (s, counts) => [0, 1].map((seat) => {
    const scored = s.scores[seat] > 0;
    const tried = counts?.[TRIED][seat] ?? 0;
    return { attempted: tried, total: counts ? (scored ? tried : Math.max(counts[HAD][seat], 1)) : null, scored };
  }),
});

/**
 * The computer seat: in each clue window it either knows the footballer and guesses right, or asks for the next clue.
 * It never guesses wrong (a wrong guess is shown to the other seat, and a made-up name would have to come from
 * somewhere). Set against people's friend duels (production aggregates, 180 days to 2026-11-30, about 11,700 rounds:
 * nobody finds the footballer in 63%; the rest are found from clue 4 on, most at clues 4 to 6): a seat of strength 0.5
 * finds one about as often as one person of such a pair.
 */
export const PISTAS_BOT_MODEL = 'pistas-bot-v1';
export const PISTAS_BOT_DEFAULT_SKILL = 0.5;
/** A person's chance to find the footballer at each clue (1-based), given nobody has yet. */
const PEOPLE_FIND = [0, 0, 0.002, 0.054, 0.05, 0.045, 0.032, 0.02, 0.014, 0.011];
export const findChance = (skill: number, clue: number): number =>
  Math.min(0.6, (PEOPLE_FIND[Math.min(PEOPLE_FIND.length, Math.max(1, clue)) - 1] ?? 0) * 2 ** ((Math.min(1, Math.max(0, skill)) - 0.5) * 2));

const pistasBotPolicy: BotPolicy<State, PistasDuelContent, PistasCommand> = {
  // One decision per clue window, and a fresh one when a pass shortens it (a plan made for the long window would land
  // after the short one closed: three such windows are a forfeit).
  decisionKey: (state, seat) => {
    const s = state.inner;
    if (state.ended !== null || s.phase !== 'clue' || s.seats[seat].locked || s.seats[seat].passed) return null;
    return `clue:${s.r}:${s.n}:${s.shortened ? 's' : 'o'}`;
  },
  decide(state, content, seat, rand, skill) {
    const speed = rand();
    const s = state.inner;
    const round = content.rounds[s.r];
    if (!round) return null;
    // Reading time first; in a shortened window whatever is left of it, acted on well before it closes.
    const thinkMs = s.shortened ? 1_500 + Math.floor(speed * 6_000) : Math.min(PD_WINDOW_MS - 3_000, 6_000 + Math.floor(speed * 16_000));
    // Whether it knows the footballer at this clue is fixed by the match, not by when it is asked: the other seat
    // asking for the next clue (which decides this window again) neither takes a find away nor gives a second chance.
    const roll = seededRng(`${state.seed}:pistas-bot:${seat}:${s.r}`, s.n).rng();
    const knows = roll < findChance(skill ?? PISTAS_BOT_DEFAULT_SKILL, s.n) && round.answer.accepted.length > 0;
    return knows
      ? { thinkMs, command: { type: 'guess', round: s.r, text: round.answer.accepted[0].slice(0, 60) } }
      : { thinkMs, command: { type: 'pass', round: s.r, clue: s.n } };
  },
};

/** The only engine of the room game `pistas` (friend matches are duels on their own runtime). */
export const PISTAS_ONLINE_VERSION = 1;
export const pistasOnlineEngine = { ...withBots(pistasRanked, pistasBotPolicy), version: PISTAS_ONLINE_VERSION };
