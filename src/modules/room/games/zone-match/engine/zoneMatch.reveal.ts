// COPY of the web's src/features/zone-match/zoneMatch.reveal.ts (one rules implementation; keep byte-identical apart from import paths).
/**
 * The showdown's playstyle reveal: both sides' cards land together, slot by slot (your first with their first), each
 * pair playing its reaction before the next; then a moment to read both loadouts. Pure (the machine schedules the
 * step's end from it; the screen lands the cards on it).
 */

import type { CardId } from './zoneMatch.cards.js';
import type { ZoneSide as DuelSide } from './zoneMatch.rules.js';

/** How long each card's reaction plays (s). */
export const CARD_REACTION_S: Record<CardId, number> = {
  'first-touch': 2.7,
  'fifty-fifty': 1.4,
  'golden-boot': 2.7,
  'captains-armband': 2.2,
  'second-ball': 2.9,
  'floodlight-failure': 1.6,
  'muddy-pitch': 2.6,
  fog: 2.8,
  'yellow-card': 2.2,
  'offside-trap': 2.3,
  'var-review': 1.7,
  'goalkeeper-gloves': 2.5,
  'park-the-bus': 2.6,
  'shin-pads': 2.2,
  'long-ball': 1.6,
  'counter-attack': 1.6,
  substitution: 1.8,
  'home-advantage': 2.6,
  'dummy-run': 2.0,
  'tiki-taka': 2.9,
  // The newer cards (zoneMatch.cardMoves).
  nutmeg: 2.6,
  'bicycle-kick': 2.6,
  'high-press': 2.6,
  'time-wasting': 2.85,
  'super-sub': 2.6,
  feint: 2.2,
  'poker-face': 2.2,
  screamer: 2.4,
  // Season 3 helplines (live only: never in a showdown reveal).
  'ask-the-fans': 1.6,
  'freeze-frame': 1.6,
  'crowd-noise': 1.6,
  'shuffle-press': 1.6,
};

/** A beat before the first pair. */
const START_MS = 500;
/** A pause after each pair's reactions before the next pair lands. */
const BETWEEN_MS = 150;
/** Once every card has landed: time to read them. */
export const REVEAL_READ_MS = 2500;

export interface RevealSchedule {
  /** When each card lands, per side (ms from the start of the step). */
  landAt: Record<DuelSide, number[]>;
  /** When the reading time starts (every card has landed and finished its reaction). */
  readFrom: number;
  /** The step's whole length. */
  total: number;
}

export function revealSchedule(decks: Record<DuelSide, readonly CardId[]>): RevealSchedule {
  const landAt: Record<DuelSide, number[]> = { player: [], opponent: [] };
  let at = START_MS;
  for (let slot = 0; slot < Math.max(decks.player.length, decks.opponent.length); slot += 1) {
    let longest = 0;
    for (const side of ['player', 'opponent'] as const) {
      const card = decks[side][slot];
      if (!card) continue;
      landAt[side].push(at);
      longest = Math.max(longest, CARD_REACTION_S[card]);
    }
    at += longest * 1000 + BETWEEN_MS;
  }
  return { landAt, readFrom: at, total: at + REVEAL_READ_MS };
}
