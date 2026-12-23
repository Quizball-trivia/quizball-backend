import { activeSeat, optionsFor, slotsOf } from '../../../draft/draft.engine.js';
import { destination, PICK_SECONDS, pickOrder, priceOf, wallet, XI, type DraftPlayer, type Pos } from '../../../draft/draft.rules.js';
import type { BotPolicy } from '../../kit/with-bots.js';
import { withBots } from '../../kit/with-bots.js';
import { MIN_TURNS_SHARE } from '../../../rank/rank.games.js';
import type { RoomEngine } from '../../room.engine.js';
import { draftRoomEngine, thaw, type DraftRoomCommand, type DraftRoomContent, type DraftRoomOptions, type DraftRoomState } from './draft.room.js';

/**
 * Football Draft for the ranked 1v1 queue. The rules are the friend room's; three things differ on a ranked table:
 *  - a seat that walks out ends the match there (a forfeit; the friend room lets the draft run on without it),
 *  - each seat's turns and hand-made picks are counted (the payout's participation rule),
 *  - an empty seat can be a computer player: on its turn it signs one of the players on the table, the best one more
 *    often the stronger it is, after a think time; with nobody it can afford it takes an academy player, as a person would.
 */
export const DRAFT_BOT_MODEL = 'draft-bot-v1';
export const DRAFT_BOT_DEFAULT_SKILL = 0.5;
const THINK_MIN_MS = 3_000;
const THINK_MAX_MS = 11_000;

const onClock = (s: DraftRoomState): number => pickOrder(s.round + s.firstSeat, s.seats)[s.turn];

/**
 * The chance the computer seat signs the best player on the table (else one further down, the further the weaker it is).
 * Set against people's ranked drafts (production 2026-12-22, 1,250 of them: a side of 78.1 on average at any Elo, 1.7
 * points being worth about 100 Elo): strength 0.5 drafts such a side, 0.4 one of about 76.4. From about 0.62 up it never
 * misses (79.4), about 1080 Elo: the rest is the luck of the squads and the season, so a bot rated higher sinks to there.
 */
export const draftBestPickChance = (skill: number): number => Math.min(1, Math.max(0.1, 0.63 + (skill < 0.5 ? 2.2 : 3.2) * (skill - 0.5)));

/** What a point of rating is worth to the side in each line (a line's weight in the overall over its places, average 1). */
const LINE_COUNTS: Record<Pos, number> = { GK: 1.32, DEF: 0.83, MID: 1.03, FWD: 1.1 };
/** Rating points a million is worth with an average budget left. */
const MILLION_COUNTS = 0.18;
/** An ordinary signing, and what is kept back for each place still open. */
const ORDINARY_RATING = 75;
const KEEP_PER_PLACE = 8;

const draftBotPolicy: BotPolicy<DraftRoomState, DraftRoomContent, DraftRoomCommand> = {
  decisionKey: (state, seat) => (state.phase === 'picking' && onClock(state) === seat ? `pick:${state.round}:${state.turn}` : null),

  decide(state, content, seat, rand, skill) {
    const [roll, missAt, speed] = [rand(), rand(), rand()];
    if (!content.universe) return null;
    const d = thaw(content.universe, content.setup, state);
    if (activeSeat(d) !== seat) return null;
    const picks = d.seats[seat].picks;
    const slots = slotsOf(d);
    const options = optionsFor(d, seat);
    const thinkMs = THINK_MIN_MS + Math.floor(speed * (THINK_MAX_MS - THINK_MIN_MS));
    if (options.length === 0) {
      // Nobody fits or can be paid for: an academy player in the first open place (the budget game's own way out).
      const open = slots.find((_, i) => !picks[i]);
      return open && content.setup.variant === 'budget' ? { thinkMs: Math.min(thinkMs, 5_000), command: { type: 'academy', round: state.round, turn: state.turn, slotId: open.id } } : null;
    }
    const rated = (p: DraftPlayer) => destination(p, slots, picks)?.rating ?? p.rating;
    let score = rated;
    if (content.setup.variant === 'budget') {
      // What the player adds to the side, less what his price could buy elsewhere: dearer the less is left per place.
      const { left, open } = wallet(picks, d.budget);
      // (On the last place money is worth nothing any more.)
      const million = open === 1 ? 0 : MILLION_COUNTS * (d.budget / slots.length / Math.max(3, left / open));
      const most = left - (open - 1) * KEEP_PER_PLACE;
      score = (p) => {
        const to = destination(p, slots, picks);
        return LINE_COUNTS[to?.slot.pos ?? p.pos] * (rated(p) - ORDINARY_RATING) - priceOf(p) * million - (priceOf(p) > most ? 100 : 0);
      };
    }
    const sorted = options.slice().sort((a, b) => score(b) - score(a) || a.id.localeCompare(b.id));
    const strength = Math.min(1, Math.max(0, skill ?? DRAFT_BOT_DEFAULT_SKILL));
    const best = draftBestPickChance(strength);
    // A miss reaches further down the table the weaker the seat: the next two for the best, up to the next eight.
    const reach = 2 + Math.round((1 - best) * 7);
    const choice = roll < best ? sorted[0] : sorted[Math.min(sorted.length - 1, 1 + Math.floor(missAt * reach))];
    return { thinkMs: Math.min(thinkMs, PICK_SECONDS * 1000 - 1_500), command: { type: 'pick', round: state.round, turn: state.turn, playerId: choice.id } };
  },
};

const bump = (counts: number[] | undefined, seat: number): number[] | undefined => counts?.map((n, i) => (i === seat ? n + 1 : n));

/** The friend room's engine with the ranked table's three differences. */
const rankedDraftEngine: RoomEngine<DraftRoomContent, DraftRoomState, DraftRoomCommand, DraftRoomOptions> = {
  ...draftRoomEngine,

  start(seats, content, nowMs, context) {
    const state = draftRoomEngine.start(seats, content, nowMs, context);
    return { ...state, had: state.status.map(() => 0), made: state.status.map(() => 0) };
  },

  tick(state, content, nowMs) {
    const next = draftRoomEngine.tick(state, content, nowMs);
    // The clock signed for the seat that was on it: a turn it had and did not take.
    return next === state ? state : { ...next, had: bump(state.had, onClock(state)) };
  },

  apply(state, content, seat, command, nowMs) {
    const applied = draftRoomEngine.apply(state, content, seat, command, nowMs);
    if (applied.error || applied.state === state) return applied;
    return { state: { ...applied.state, had: bump(state.had, seat), made: bump(state.made, seat) } };
  },

  seatsChanged(state, changes, nowMs) {
    const next = draftRoomEngine.seatsChanged(state, changes, nowMs);
    // A walk-out during the draft ends a ranked match there: the one who stayed has won (never an "over" without
    // seasons: the standings would read as a draw).
    if (next.phase === 'picking' && next.status.some((st) => st === 'withdrawn')) return { ...next, phase: 'cancelled', deadline: nowMs };
    return next;
  },

  // Places only: the rated outcome reads a seat's points as "it scored", and a drafted side's season points are no sign
  // of having played (the clock's signings earn them too). The season table itself is drawn from the view.
  standings: (state) => draftRoomEngine.standings(state).map((row) => ({ ...row, points: 0 })),
  // A seat withdrawn when the match ended walked out of the draft (leaving after full time does not reach the state).
  forfeited: (state) => state.status.map((st) => st === 'withdrawn' && state.phase !== 'over'),
  // Every pick is legal, so nothing here is "a right answer": a loss pays a seat that made at least half of its picks by
  // hand (one turn that ran out does not take the match away from it).
  participation: (state) => state.status.map((_, seat) => {
    const [attempted, total] = [state.made?.[seat] ?? 0, state.had ? state.had[seat] : null];
    return { attempted, total, scored: attempted > 0 && total !== null && attempted / total >= MIN_TURNS_SHARE };
  }),
  /** Rounds in which both seats signed. */
  unitsPlayed: (state) => Math.min(XI, ...state.picks.map((row) => row.filter(Boolean).length)),
};

/** Version 2 because its stored state wraps the game's (`game`, `bots`); friend rooms keep version 1. */
export const DRAFT_ONLINE_VERSION = 2;
export const draftOnlineEngine = { ...withBots(rankedDraftEngine, draftBotPolicy), version: DRAFT_ONLINE_VERSION };
