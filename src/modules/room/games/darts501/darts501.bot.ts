import { D501, scoreDart, type Board } from '../../../darts501/darts501.rules.js';
import type { BotPolicy } from '../../kit/with-bots.js';
import { withBots } from '../../kit/with-bots.js';
import type { RoomEngine } from '../../room.engine.js';
import { participationOf, TURN_MS, withDartCounters, type Darts501Command, type Darts501Content, type Darts501State } from './darts501.engine.js';
import { darts501RoomEngine } from './darts501.room.js';

/**
 * A computer seat for Football Darts 501. On its turn it thinks of a few of the category's footballers (the famous ones
 * come to mind first), and throws one: when it "knows the numbers" the one that checks out or takes the most off without
 * busting, otherwise any of them; a weaker seat more often names someone who is not in the category at all. Now and then
 * it lets a turn run out. Its dart goes through the same judge as a player's.
 */
export const DARTS501_BOT_MODEL = 'darts501-bot-v1';
export const DARTS501_BOT_DEFAULT_SKILL = 0.5;
const THINK_MIN_MS = 4_000;
const THINK_MAX_MS = 14_000;
const MAX_ATTEMPTS = 3;
const RUN_OUT_CHANCE = 0.03;
const WRONG_PREFIXES = ['ma', 'jo', 'da', 'al', 'ro', 'lu', 'an', 'mi', 'ca', 'pa', 'fr', 'di', 'ga', 'ra', 'se', 'th', 'ke', 'ed'];

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
/**
 * How often the seat names someone outside the category, and how often it knows the numbers of those it thinks of.
 * Set against people's solo daily results (production aggregates, 60 days to 2026-11-30, about 5,200 full runs: a
 * checkout in 41%, in 7.9 darts; 60 left otherwise; 64% of darts score, 11% miss): a seat of strength 0.5 throwing ten
 * darts alone checks out in about 40% and is left on about 65.
 */
export const dartsMissChance = (skill: number): number => 0.05 + 0.24 * (1 - clamp01(skill));
export const dartsKnowsChance = (skill: number): number => 0.12 + 0.72 * clamp01(skill);
const sampleSize = (skill: number): number => 2 + Math.round(6 * clamp01(skill));

export interface DartOption { eid: string; value: number; fame: number }

/**
 * The footballer to throw from those still available, or null for "someone outside the category". Pure; `rand` is the
 * seat's own stream. Always an answer when `pool` is not empty and the miss roll does not fire.
 */
export function chooseDart(pool: readonly DartOption[], remaining: number, skill: number, rand: () => number): string | null {
  const [missRoll, knowsRoll] = [rand(), rand()];
  if (pool.length === 0 || missRoll < dartsMissChance(skill)) return null;
  const byFame = pool.slice().sort((a, b) => b.fame - a.fame || (a.eid < b.eid ? -1 : 1));
  const sample: DartOption[] = [];
  for (let i = 0; i < sampleSize(skill) * 3 && sample.length < sampleSize(skill); i += 1) {
    const option = byFame[Math.min(byFame.length - 1, Math.floor(rand() ** 2 * byFame.length))];
    if (!sample.includes(option)) sample.push(option);
  }
  if (knowsRoll >= dartsKnowsChance(skill)) return sample[Math.floor(rand() * sample.length)].eid;
  const read = sample.map((option) => ({ option, ...scoreDart(remaining, option.value) }));
  const out = read.filter((r) => r.verdict === 'checkout').sort((a, b) => b.after - a.after)[0];
  if (out) return out.option.eid;
  const scoring = read.filter((r) => r.verdict === 'score').sort((a, b) => b.option.value - a.option.value)[0];
  // Nobody it thinks of helps: it still throws (the smallest number), as a player with a dart in hand does.
  return (scoring ?? read.slice().sort((a, b) => a.option.value - b.option.value)[0]).option.eid;
}

const optionsOf = (board: Board, used: ReadonlySet<string>): DartOption[] =>
  [...board.entries].flatMap(([eid, value]) => (used.has(eid) || !board.coverage.has(eid) ? [] : [{ eid, value, fame: board.directory.entity(eid)?.fame ?? 0 }]));

const darts501BotPolicy: BotPolicy<Darts501State, Darts501Content, Darts501Command> = {
  decisionKey: (state, seat) => (state.phase === 'turn' && state.turn === seat ? `turn:${state.epoch}:${state.attempts}` : null),

  decide(state, content, seat, rand, skill) {
    const [speed, runOut, wrongAt] = [rand(), rand(), rand()];
    const board = content.boards?.[state.leg];
    if (!board || state.attempts >= MAX_ATTEMPTS) return null;
    // A turn left to the clock now and then, never two in a row (three bench a seat).
    if (state.attempts === 0 && state.idle[seat] === 0 && runOut < RUN_OUT_CHANCE) return null;
    const strength = skill ?? DARTS501_BOT_DEFAULT_SKILL;
    const used = new Set(state.thrown.flatMap((d) => (d.e ? [d.e] : [])));
    const throwAt = (eid: string) => {
      const entity = board.directory.entity(eid);
      if (!entity) return null;
      const thinkMs = Math.min(TURN_MS - 1_500, THINK_MIN_MS + Math.floor(speed * (THINK_MAX_MS - THINK_MIN_MS)));
      return { thinkMs, command: { type: 'throw' as const, epoch: state.epoch, attempt: state.attempts, text: (entity.known || entity.name).slice(0, 60), pick: eid } };
    };
    const pool = optionsOf(board, used);
    let eid = chooseDart(pool, state.remaining[seat], strength, rand);
    if (eid === null) {
      // Someone real who is not in the category (and whose numbers we have, so it is a miss, not a free answer).
      const prefix = WRONG_PREFIXES[Math.floor(wrongAt * WRONG_PREFIXES.length)];
      const wrong = board.directory.suggest(prefix, 8).filter((x) => !board.entries.has(x.eid) && board.coverage.has(x.eid) && !used.has(x.eid));
      eid = wrong[Math.floor(rand() * wrong.length)]?.eid ?? pool[Math.floor(rand() * pool.length)]?.eid ?? null;
    }
    // (A name the directory cannot show is passed over for the next one: a seat with a dart to throw never sits a turn
    // out for that, let alone three.)
    for (const candidate of [eid, ...pool.map((option) => option.eid)]) {
      const planned = candidate === null ? null : throwAt(candidate);
      if (planned) return planned;
    }
    return null;
  },
};

/**
 * The friend room's engine for a ranked table: the counters on, and a match that ends before a leg was finished because
 * one seat quit (left, or was benched for idling) is a result (a forfeit), never a cancelled match: idling out of the
 * first leg is not a way to make a rated match vanish.
 */
const quitEnds = (s: Darts501State): Darts501State => (s.phase === 'cancelled' && s.quit.filter(Boolean).length === 1 ? { ...s, phase: 'over' } : s);
const rankedDarts501Engine: RoomEngine<Darts501Content, Darts501State, Darts501Command, null> = {
  ...darts501RoomEngine,
  start: (seats, content, nowMs, context) => withDartCounters(darts501RoomEngine.start(seats, content, nowMs, context)),
  tick: (state, content, nowMs) => quitEnds(darts501RoomEngine.tick(state, content, nowMs)),
  seatsChanged: (state, changes, nowMs) => quitEnds(darts501RoomEngine.seatsChanged(state, changes, nowMs)),
  forfeited: (state) => state.quit,
  participation: (state) => participationOf(state),
  /**
   * Legs finished in which somebody scored; and the open leg too once a seat has checked out in it (a quitter still to
   * throw in that round does not take the leg from the seat that won it).
   */
  unitsPlayed: (state) => (state.liveLegs ?? state.revealed) + (state.revealed <= state.leg && state.finishing.length > 0 ? 1 : 0),
};

/** Version 2 because its stored state wraps the game's (`game`, `bots`); friend rooms keep version 1. */
export const DARTS501_ONLINE_VERSION = 2;
export const darts501OnlineEngine = { ...withBots(rankedDarts501Engine, darts501BotPolicy), version: DARTS501_ONLINE_VERSION };
export { D501 };
