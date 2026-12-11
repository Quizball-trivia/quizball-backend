import type { BotPolicy } from '../../kit/with-bots.js';
import { withBots } from '../../kit/with-bots.js';
import type { RoomEngine } from '../../room.engine.js';
import { CARD_MS, type DatoFalsoCommand, type DatoFalsoContent, type DatoFalsoState } from './dato-falso.engine.js';
import { datoFalsoRoomEngine } from './dato-falso.room.js';
import { DF_CARDS, DF_OPTIONS, type DfDifficulty } from './dato-falso.rules.js';

/**
 * A computer seat for Football Odd One Out (Dato falso rooms): it picks one option per card, the fake one with a chance
 * that follows the card's difficulty and its own strength; it plays no jokers and never leaves a card unanswered (two
 * in a row would make it idle, and a quick opponent would then close every card before it could pick). Set against
 * people's picks in real rooms (production aggregates, 120 days to 2026-11-30, about 60,000 picks: right on 56% of
 * easy, 37% of medium and 30% of hard cards; one in five is chance): a seat of strength 0.5 picks like that.
 */
export const DATO_FALSO_BOT_MODEL = 'dato-falso-bot-v1';
export const DATO_FALSO_BOT_DEFAULT_SKILL = 0.5;
const THINK_MIN_MS = 4_000;
const THINK_MAX_MS = 15_000;
const PEOPLE_RIGHT = { easy: 0.56, medium: 0.375, hard: 0.295 } as const;
/** The chance the seat finds the fake: people's rate for the difficulty, half a point up or down across the strength scale. */
export const fakeFoundChance = (skill: number, difficulty: DfDifficulty): number =>
  Math.min(0.95, Math.max(0.12, PEOPLE_RIGHT[difficulty] + (Math.min(1, Math.max(0, skill)) - 0.5) * 0.5));

const datoFalsoBotPolicy: BotPolicy<DatoFalsoState, DatoFalsoContent, DatoFalsoCommand> = {
  decisionKey: (state, seat) => (state.phase === 'card' && state.picks[seat] === null ? `card:${state.card}` : null),
  decide(state, content, seat, rand, skill) {
    // (The think time is drawn first and never depends on the pick.)
    const [speed, roll, at] = [rand(), rand(), rand()];
    const card = content.cards[state.card];
    if (!card) return null;
    const others = Array.from({ length: DF_OPTIONS }, (_, i) => i).filter((i) => i !== card.fake);
    const option = roll < fakeFoundChance(skill ?? DATO_FALSO_BOT_DEFAULT_SKILL, card.difficulty) ? card.fake : others[Math.min(others.length - 1, Math.floor(at * others.length))];
    // A seat that just missed a card answers early.
    const thinkMs = state.missed[seat] > 0 ? 1_200 + Math.floor(speed * 1_500) : Math.min(CARD_MS - 1_500, THINK_MIN_MS + Math.floor(speed * (THINK_MAX_MS - THINK_MIN_MS)));
    return { thinkMs, command: { type: 'pick', card: state.card, option } };
  },
};

/** The friend room's engine with what a ranked table reports for the payout. */
const rankedDatoFalsoEngine: RoomEngine<DatoFalsoContent, DatoFalsoState, DatoFalsoCommand, null> = {
  ...datoFalsoRoomEngine,
  // A walk-out ends a ranked table at once, the seat that stayed winning even while it is only away (the friend room
  // waits for an away seat, and would cancel if its absence ran out: on a ranked table that would erase the leaver's
  // loss). Both gone at once: cancelled.
  seatsChanged(state, changes, nowMs) {
    // The last card is on screen: the score stands, whoever closes the page now.
    const decided = state.phase === 'reveal' && state.results.length >= DF_CARDS;
    if (decided && changes.some((c) => c.change === 'leave')) return { ...state, phase: 'over' };
    const next = datoFalsoRoomEngine.seatsChanged(state, changes, nowMs);
    if (next.phase === 'over' || next.phase === 'cancelled') return next;
    const gone = next.status.filter((st) => st === 'withdrawn').length;
    return gone === 0 ? next : { ...next, phase: gone >= next.status.length ? 'cancelled' : 'over' };
  },
  participation: (state) => state.status.map((_, seat) => ({
    attempted: state.results.filter((r) => r.entries[seat]?.pick !== null && r.entries[seat]?.pick !== undefined).length,
    total: state.results.length,
    scored: state.results.some((r) => r.entries[seat]?.right === true),
  })),
  /** Cards revealed. */
  unitsPlayed: (state) => state.results.length,
};

/** Version 2 because its stored state wraps the game's (`game`, `bots`); friend rooms keep version 1. */
export const DATO_FALSO_ONLINE_VERSION = 2;
export const datoFalsoOnlineEngine = { ...withBots(rankedDatoFalsoEngine, datoFalsoBotPolicy), version: DATO_FALSO_ONLINE_VERSION };
