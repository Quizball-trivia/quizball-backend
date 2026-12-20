// COPY of the web's src/features/zone-match/zoneMatch.machine.ts (one rules implementation; keep byte-identical apart from import paths).
/**
 * Zone match prototype state machine: playstyles → each side's 5 random categories → ten possession rounds (one
 * continuous match; the attacker picks one of their categories at the start of each attack) → full time.
 * Timed transitions arrive as ADVANCE actions from the screen's clock; both players act through the same actions
 * (the scripted opponent included), so the rules apply to both sides alike.
 */

import type { GameQuestion } from './gameQuestion.js';
import { decideNumericDuel, type DuelGuess, type DuelReason, type DuelSide } from './numericDuel.js';
import { rand } from './zoneMatch.random.js';
import { MATCH_ROUNDS, otherZoneSide, pitchLabel, resolveBattle, type BattleOutcome, type Possession } from './zoneMatch.rules.js';
import {
  CARD_BY_ID,
  TIKI_TAKA_DUELS,
  completeDeck,
  legalDeck,
  decideDuel,
  movementMods,
  roleAllows,
  type ActiveCards,
  type CardId,
  type CardPhase,
  type OutcomeNote,
  BLUFF_CARDS,
  BLUFF_FAKES,
  FREEZE_MS,
  NOISE_MS,
} from './zoneMatch.cards.js';
import { ENERGY_MAX, ENERGY_START, RULES } from './zoneMatch.playtest.js';
import { answerPoints, nextShooter, resolveKick, SHOOTOUT_MAX_KICKS, shootoutTiebreak, shootoutWinner, type Kick, type ShootoutDecider } from './zoneMatch.shootout.js';

// ── Timings ──────────────────────────────────────────────────────────────────

/** The found → VS reveal before the draft (owner 2026-11-27): the search's stadium turns the "???" card into the
 *  opponent's and both cards fly to the VS. */
export const SHOWDOWN_MS = 3000;
/** After the VS screen, the showdown shows both decks so each player knows what the other can play: its length is the
 *  reveal's schedule (zoneMatch.reveal — every card's reaction in turn, then time to read). */
/** Both sides' five categories shown, then a short countdown to the coin toss. */
export const CATEGORY_REVEAL_MS = 3000;
/** The attacker picks this attack's category. */
export const CATEGORY_PICK_MS = 8000;
/** The category just picked (or drawn by the clock) is shown to both sides before the duel opens. */
export const CATEGORY_SHOWN_MS = 2400;
/** Categories dealt to each side. */
export const CATEGORY_COUNT = 5;
export const NUMERIC_MS = 15_000;
export const BOTH_IN_HOLD_MS = 600;
/** The sky shot: kick, the climb (up to 2.3 s), the distances, the winner and the verdict. */
export const NUMERIC_REVEAL_MS = 6000;
/** The coin toss: up to 2 s to call it, the flip, then the result and kick-off (5 s in all). */
export const COIN_CALL_MS = 2000;
export const LINEUP_MS = 5000;
export const CARD_PICK_MS = 8000;
/** Face-up cards: long enough to read what each one does to you. */
export const CARD_REVEAL_MS = 4500;
export const HOME_PICK_MS = 6000;
export const MCQ_MS = 12_000;
/** Penalty shootout: the countdown, the points' bar battle, the kick (the 3D shot plays it), the final result. */
export const SHOOTOUT_INTRO_MS = 3600;
export const SHOOTOUT_BATTLE_MS = 4200;
export const SHOOTOUT_KICK_MS = 3600;
export const SHOOTOUT_DONE_MS = 3200;
/** Who picked what, before anything else moves. */
export const MCQ_REVEAL_MS = 3000;
/** Long enough to read the result card (playtest: shorter results were easy to miss). */
export const OUTCOME_MS = 3600;
/** Added to every result: the ✓ / ✗ marks and the reason arrow along the pitch (why the ball moved). */
export const REASON_MS = 1000;
/** The strike and the flight, then a whole celebration before play resumes. */
export const GOAL_OUTCOME_MS = 4600;
/** A steal-and-score: the tackle, then the shot and the celebration. */
export const STOLEN_GOAL_OUTCOME_MS = 6000;
/**
 * The step overlay fading in over the 3D view after a result (or the kick-off board): the next duel's first clock
 * starts once it is in, so no pick or answer time is spent behind the fade.
 */
export const OVERLAY_IN_MS = 300;
/** The draft: both sides have this long for their bans (a ban not made in time is lost: nothing is banned for the side). */
export const DRAFT_BAN_MS = 15000;
/** Before the draft clock: the screen comes in. */
export const DRAFT_LEAD_MS = 800;
/** Every ban shown together (the ✕ stamps). */
export const DRAFT_BAN_REVEAL_MS = 2800;
/** The deal: the banned cards go, the rest are shuffled and dealt out to the two hands. */
export const DRAFT_DEAL_MS = 5200;
export const NAMES: Record<DuelSide, string> = { player: 'You', opponent: 'rustaveli99' };

// ── State ────────────────────────────────────────────────────────────────────

export interface Category {
  id: string;
  name: string;
  imageUrl: string | null;
  icon: string | null;
}


export interface NumericDuel {
  key: number;
  question: NumericItem;
  guesses: Record<DuelSide, DuelGuess>;
  startedAt: number;
  deadline: number;
  result: {
    answer: number;
    guesses: Record<DuelSide, number | null>;
    diffs: Record<DuelSide, number | null>;
    winner: DuelSide;
    reason: DuelReason;
  } | null;
}

export interface Mcq {
  key: number;
  question: GameQuestion;
  categoryName: string;
  /** The category had no unused question left, so a general one stands in. */
  offCategory: boolean;
  answers: Record<DuelSide, number | null>;
  /** When each side's answer went in (for who was faster). */
  answeredAt: Record<DuelSide, number | null>;
  /** Wrong answers already used up by Second Ball. */
  firstMiss: Record<DuelSide, number | null>;
  startedAt: number;
  deadline: number;
  /** Options hidden by each side's 50/50. */
  hidden: Record<DuelSide, number[]>;
  /** Time Wasting: ms taken off each side's answering time. */
  squeeze?: Record<DuelSide, number>;
  /** When each side's 50/50 was played (the screen cuts the two answers out over a beat). */
  hiddenAt: Record<DuelSide, number | null>;
  /**
   * Seat views only (zoneMatch.view; the engine never sets it): whether this seat's own locked answer is right, sent
   * before the reveal while the right answer itself stays hidden.
   */
  mine?: 'correct' | 'wrong';
  /**
   * Season 3 helplines (engine v5; absent before one is used). Ask the Fans: the side's fan poll, % per option in the
   * question's own order — a seat view keeps only its own.
   */
  fans?: Record<DuelSide, number[] | null>;
  /**
   * Shuffle Press: the order a side sees the options in (display position → option), fixed when the question opens.
   * A seat view shows the options (and every option index) in its own order and drops the other side's.
   */
  order?: Record<DuelSide, number[] | null>;
  /** Crowd Noise: until when each side's answers wobble. */
  noiseUntil?: Record<DuelSide, number | null>;
  /** Freeze Frame: ms added to the deadline in all (each one also squeezes the other side by as much). */
  extended?: number;
  /** Second Ball's retry already spent on the question a Swap replaced: it doesn't come back on this one. */
  retried?: Record<DuelSide, boolean>;
}

/** What a firing card did: an id the screen words in the seat's language (zoneMatch.copy). */
export type CardEffectKey =
  | 'gloves-on' | 'tiki-on' | 'yellow-on' | 'floodlight-on' | 'fog-on' | 'mud-on' | 'bluff-no-effect'
  | 'home-cancel-out' | 'home-category' | 'boot-beats-gloves' | 'gloves-saved' | 'boot-beats-bus' | 'boot-no-tiebreak'
  | 'first-touch-won' | 'long-ball-goal' | 'long-ball-lands' | 'long-ball-cut' | 'offside-won'
  | 'armband-goal' | 'armband-zone' | 'tiki-zone' | 'counter-break' | 'bus-stopped' | 'bus-no-ground'
  | 'second-ball-retry' | 'first-touch-cancel-out' | 'reaction-wasted' | 'shin-pads-blocked' | 'var-cancelled'
  | 'fifty-gone' | 'substitution-new' | 'first-touch-live' | 'time-wasting-live' | 'played'
  | 'fans-on' | 'freeze-on' | 'noise-on' | 'shuffle-on' | 'second-ball-on';

/**
 * A card doing something: what the screen shows as the card "firing". The screen words `effect` from its own seat;
 * `against` names any card it refers to.
 */
export interface CardEvent {
  id: number;
  duelNo: number;
  side: DuelSide;
  card: CardId;
  effect: CardEffectKey;
  /** tiki-zone: the duels its run has left. */
  left?: number;
  /** home-category: the chosen category (the seat's view has its name in the seat's language). */
  categoryId?: string;
  /** reveal: as the question opens · question: during it · result: when the duel is settled. */
  phase: 'reveal' | 'question' | 'result';
  /** The other side's card this one cancelled, stopped or beat. */
  against?: { side: DuelSide; card: CardId };
}

/** The outcome note of a shot stopped by Goalkeeper Gloves before any question. */
export const GLOVES_SAVE_NOTE: OutcomeNote = 'gloves-save';

export type Stage = 'idle' | 'showdown' | 'deckReveal' | 'draft' | 'categories' | 'lineup' | 'play' | 'shootout' | 'fulltime';
/** A side's record in a category before the match: [answered, correct] (all their earlier matches). */
export type DraftStat = [answered: number, correct: number];
/**
 * The category draft before the match: from a shared pool each side bans up to DRAFT_BANS (together, hidden until the
 * bans are shown), then what is left is shuffled and dealt, CATEGORY_COUNT to each side. Nobody picks a category.
 */
export interface DraftState {
  pool: string[];
  step: 'ban' | 'banReveal' | 'deal';
  /** Each side's bans, in the order made (at most DRAFT_BANS; fewer when its time ran out). */
  bans: PerSide<string[]>;
  /** The hands the deal made, in deal order: null until the deal. */
  hands: PerSide<string[]> | null;
  /**
   * The side the first card of the deal goes to (then turn about). It is turned round with the rest for the other
   * seat, so both screens play the same deal: the same card leaves the deck for the same player at the same moment.
   */
  dealFirst?: DuelSide;
  stats: PerSide<Record<string, DraftStat>>;
}
/** The penalty shootout's steps: the countdown, the question, the bar battle of the points, the kick, the result. */
export type ShootoutStep = 'intro' | 'mcq' | 'battle' | 'kick' | 'done';
export interface ShootoutState {
  /** Who shot first (the side that kicked off the match). */
  opener: DuelSide;
  kicks: Kick[];
  step: ShootoutStep;
  winner: DuelSide | null;
  /** Level after every kick: how it was settled (faster right answers, or the coin). */
  decidedBy?: ShootoutDecider;
  /** The goal every penalty is taken at, picked at random: the one the player attacks ('right') or defends ('left'). */
  goal: 'left' | 'right';
}
/** `category`: the attacker picks this attack's category (the first step of every round). */
export type BattleStep = 'category' | 'categoryShown' | 'cards' | 'reveal' | 'mcq' | 'mcqReveal' | 'numeric' | 'numericReveal' | 'outcome';
/** When cards can be played: only before a round's first duel, or before every duel. */
export type CardWindowMode = 'round' | 'question';

type PerSide<T> = Record<DuelSide, T>;
const both = <T,>(value: T): PerSide<T> => ({ player: value, opponent: value });

export interface MatchState {
  stage: Stage;
  /** Bumped on every scheduled transition so the clock re-arms. */
  seq: number;
  advanceAt: number | null;
  score: PerSide<number>;
  /** Who kicked off the match (the coin toss). */
  kickoff: DuelSide;
  categoryPool: Category[];
  /** Each side's five categories, dealt at random before kick-off. */
  categories: PerSide<Category[]>;
  /** Ids of the categories each side has already attacked with. */
  usedCategories: PerSide<string[]>;
  /** The category of the attack in progress (every question of the round comes from it). */
  roundCategory: Category | null;
  numeric: NumericDuel | null;
  /** 0-based round (possession) number; the match has MATCH_ROUNDS. */
  round: number;
  possession: Possession;
  battleStep: BattleStep;
  mcq: Mcq | null;
  outcome: BattleOutcome | null;
  outcomeNote: OutcomeNote | null;
  /** Where the ball was before the last duel — the pitch replays a goal from there. */
  outcomeFrom: Possession | null;
  /** The previous duel's result, kept on screen through the next duel. */
  lastOutcome: BattleOutcome | null;
  lastOutcomeNote: OutcomeNote | null;
  /** Every answered duel per side, for the full-time stats (null = no answer). */
  answerLog: PerSide<Array<'correct' | 'wrong' | null>>;
  usedQuestionIds: string[];
  usedNumericIds: string[];
  feed: string[];
  // cards
  windowMode: CardWindowMode;
  /** Each side's playstyles (up to 3, within the loadout budget), chosen before the search and revealed at the showdown. */
  deck: PerSide<CardId[]>;
  used: PerSide<CardId[]>;
  /** Global duel counter (1-based once play starts). */
  duelNo: number;
  duelInRound: number;
  /** This duel has a card window (blind pick, reveal, live cards, reactions). */
  cardWindow: boolean;
  /** Blind pick: undefined while still deciding, null for no card. */
  choice: PerSide<CardId | null | undefined>;
  /** Every card played this duel (blind, reaction, live). */
  played: PerSide<CardId[]>;
  /** The side's blind card was cancelled by VAR or Shin Pads. */
  cancelled: PerSide<boolean>;
  /** What a Dummy Run showed the other side. */
  dummyShownAs: PerSide<CardId | null>;
  gloves: PerSide<boolean>;
  tiki: PerSide<number>;
  /** Rule variant (RULES.energy): each side's energy to pay for playstyles during the match. */
  energy: PerSide<number>;
  /** The side can't play cards up to and including this duel number. */
  yellowThrough: PerSide<number>;
  homeCategoryId: string | null;
  /** A drawn match's penalty shootout (null until there is one). */
  shootout: ShootoutState | null;
  /** The latest cards to fire, oldest first (a short rolling window). */
  cardEvents: CardEvent[];
  /** The category draft (absent on states stored before it existed, null when the match doesn't draft). */
  draft?: DraftState | null;
  /**
   * Season 3 (engine v5): each side plays the helplines it picked before the search (its own, exact deck), Second Ball
   * among them as a live helpline. Absent on every other match.
   */
  items?: boolean;
  /** A Shuffle Press waiting for the side's next question (v5). */
  shuffleNext?: PerSide<boolean>;
}

/** A number question for the tiebreak (the answer is `value`; it reaches a player only at the reveal). */
export interface NumericItem {
  id: string;
  /** The category it belongs to. Absent only in packs dealt before number questions had one. */
  categoryId?: string;
  /** Text per language. */
  prompt: Record<string, string>;
  unit: Record<string, string>;
  value: number;
  /** Granularity of the answer, used to round scripted guesses. */
  step: number;
  /** Decimals a guess may carry. */
  precision: number;
}

export interface Content {
  mcqByCategory: Record<string, GameQuestion[]>;
  fallbackMcqs: GameQuestion[];
  /** The number questions for the tiebreak (the match takes unused ones first). */
  numerics: NumericItem[];
}

export type Action =
  /** `draft`: the players draft their categories from `pool` (ids of categoryPool); without it they are dealt at random. */
  | { type: 'RESTART'; categoryPool: Category[]; decks: PerSide<CardId[]>; windowMode: CardWindowMode; now: number; draft?: { pool: string[]; stats: PerSide<Record<string, DraftStat>> }; items?: boolean }
  | { type: 'DRAFT_BAN'; side: DuelSide; categoryId: string; now: number }
  /** Abandon the match: no timers stay armed and the scripted opponent goes quiet. */
  | { type: 'RESET' }
  | { type: 'SET_WINDOW_MODE'; windowMode: CardWindowMode }
  | { type: 'ADVANCE'; content: Content; now: number }
  | { type: 'GUESS'; side: DuelSide; value: number; now: number }
  /** `questionId`: the question the answer was given to — a stale tap on a substituted question is dropped. */
  | { type: 'ANSWER'; side: DuelSide; index: number; questionId?: string; now: number }
  /** The attacker picks this attack's category from their unused ones. */
  | { type: 'PICK_CATEGORY'; side: DuelSide; categoryId: string; content: Content; now: number }
  | { type: 'CHOOSE_CARD'; side: DuelSide; card: CardId | null; now: number }
  /** VAR Review or Shin Pads, against the card the other side just revealed. */
  | { type: 'PLAY_REACTION'; side: DuelSide; card: CardId; now: number }
  | { type: 'PLAY_LIVE'; side: DuelSide; card: CardId; content: Content; now: number }
  /** Home Advantage: its owner picks the duel's category during the reveal. */
  | { type: 'CHOOSE_HOME_CATEGORY'; categoryId: string; side?: DuelSide }
  /** Dev Card Lab: one staged duel from `possession`, with these decks. */
  | { type: 'LAB_DUEL'; categoryPool: Category[]; decks: PerSide<CardId[]>; possession: Possession; content: Content; now: number }
  /** Dev shootout lab: straight to penalties at a level score. */
  | { type: 'LAB_SHOOTOUT'; categoryPool: Category[]; opener: DuelSide; now: number };

export const IDLE: MatchState = {
  stage: 'idle',
  seq: 0,
  advanceAt: null,
  score: both(0),
  kickoff: 'player',
  categoryPool: [],
  categories: both([]),
  usedCategories: both([]),
  roundCategory: null,
  numeric: null,
  round: 0,
  possession: { attacker: 'player', zone: 'centre' },
  battleStep: 'mcq',
  mcq: null,
  outcome: null,
  outcomeNote: null,
  outcomeFrom: null,
  lastOutcome: null,
  lastOutcomeNote: null,
  answerLog: both([]),
  usedQuestionIds: [],
  usedNumericIds: [],
  feed: [],
  windowMode: 'round',
  deck: both([]),
  used: both([]),
  duelNo: 0,
  duelInRound: 0,
  cardWindow: false,
  choice: both(undefined),
  played: both([]),
  cancelled: both(false),
  dummyShownAs: both(null),
  gloves: both(false),
  tiki: both(0),
  energy: both(0),
  yellowThrough: both(0),
  homeCategoryId: null,
  shootout: null,
  cardEvents: [],
  draft: null,
};

const coinFlip = (): DuelSide => (rand() < 0.5 ? 'player' : 'opponent');
const plural = (side: DuelSide, verb: string) => (side === 'player' ? verb : `${verb}s`);

function shuffled<T>(items: readonly T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

const schedule = (s: MatchState, patch: Partial<MatchState>, advanceAt: number | null): MatchState => ({
  ...s,
  ...patch,
  advanceAt,
  seq: s.seq + 1,
});

const log = (s: MatchState, ...lines: string[]) => [...lines.reverse(), ...s.feed].slice(0, 14);

function fire(
  events: CardEvent[],
  duelNo: number,
  side: DuelSide,
  card: CardId,
  effect: CardEffectKey,
  phase: CardEvent['phase'],
  against?: CardId,
  extra?: Pick<CardEvent, 'left' | 'categoryId'>,
): CardEvent[] {
  const id = (events[events.length - 1]?.id ?? 0) + 1;
  const event: CardEvent = { id, duelNo, side, card, effect, phase, ...extra, ...(against ? { against: { side: otherZoneSide(side), card: against } } : {}) };
  return [...events, event].slice(-16);
}

// ── Cards ────────────────────────────────────────────────────────────────────

/** Cards that take effect this duel: blind cards cancelled by VAR or Shin Pads, and Dummy Runs, have none. */
export function activeCards(s: MatchState): ActiveCards {
  const live = (side: DuelSide) =>
    // The cancelled card is the blind pick itself (`choice`), whatever its timing is now (Fog was blind before helplines).
    s.played[side].filter((id, i) => !(i === 0 && s.cancelled[side] && s.choice[side] === id) && !BLUFF_CARDS.includes(id));
  return { player: live('player'), opponent: live('opponent') };
}

/** The blind card `side` shows the other side at the reveal: a Dummy Run shows as its fake sabotage. */
export function revealedCard(s: MatchState, side: DuelSide): CardId | null {
  const card = s.choice[side] ?? null;
  return card && BLUFF_CARDS.includes(card) ? s.dummyShownAs[side] : card;
}

/** Why a card can't be played right now: an id the screen words in the seat's language (zoneMatch.copy). */
export type CardBlocker =
  | 'not-in-deck' | 'no-energy' | 'used-match' | 'live-only' | 'reaction-only' | 'blind-only' | 'round-start-only'
  | 'yellow-carded' | 'one-per-question' | 'attack-only' | 'defend-only' | 'shot-only' | 'no-categories' | 'centre-only'
  | 'level-or-behind' | 'nothing-to-bring-back' | 'after-reveal-only' | 'no-card-to-answer' | 'shin-pads-sabotage-only'
  | 'they-answered';

/** Why `side` can't answer the other side's revealed card with `card` (VAR Review or Shin Pads), or null when it can. */
export function reactionBlocker(s: MatchState, side: DuelSide, card: CardId): CardBlocker | null {
  const target = otherZoneSide(side);
  if (s.stage !== 'play' || s.battleStep !== 'reveal') return 'after-reveal-only';
  const seen = revealedCard(s, target);
  if (!seen || s.cancelled[target]) return 'no-card-to-answer';
  if (card === 'shin-pads' && CARD_BY_ID[seen].type !== 'sabotage') return 'shin-pads-sabotage-only';
  return cardBlocker(s, side, card, 'reaction');
}

/** The attacker's cards that get past Goalkeeper Gloves. */
const beatsGloves = (cards: CardId[]) =>
  cards.includes('golden-boot') || cards.includes('nutmeg') || cards.includes('bicycle-kick');

/** Each side attacks MATCH_ROUNDS / 2 times. */
export const ATTACKS_EACH = MATCH_ROUNDS / 2;

/**
 * Attacks the side still has, counting the one in progress until its round is over. Turns always alternate, so the
 * rounds ahead go to the sides in turn from the round on screen (its attacker during a result is the one that just
 * attacked: `outcomeFrom`).
 */
export function attacksLeft(s: MatchState, side: DuelSide): number {
  if (s.stage === 'fulltime') return 0;
  if (s.stage !== 'play') return ATTACKS_EACH;
  const result = s.battleStep === 'outcome';
  const current = result && s.outcomeFrom ? s.outcomeFrom.attacker : s.possession.attacker;
  const from = s.round + (result && s.outcome?.roundOver ? 1 : 0);
  let left = 0;
  for (let round = from; round < MATCH_ROUNDS; round += 1) {
    if (((round - s.round) % 2 === 0 ? current : otherZoneSide(current)) === side) left += 1;
  }
  return left;
}

/** The side's attack in round `round` (0-based) is its nth (1-based). */
export function attackNumber(round: number): number {
  return Math.floor(round / 2) + 1;
}

/**
 * What the player may see of the opponent's used playstyles. While an opponent's Dummy Run is still up for VAR, it
 * shows as the sabotage card it pretends to be — that card spent — so the bluff holds.
 */
export function opponentPublicView(s: MatchState): { used: CardId[] } {
  const fake = s.dummyShownAs.opponent;
  const bluffing = s.battleStep === 'reveal' && !!s.choice.opponent && BLUFF_CARDS.includes(s.choice.opponent) && !s.cancelled.opponent && fake !== null;
  if (!bluffing) return { used: s.used.opponent };
  return { used: [...s.used.opponent.filter((id) => !BLUFF_CARDS.includes(id)), fake] };
}

export interface DuelStakes {
  /** 'answers' while the question is open; 'numeric' once both were right and the number question decides. */
  mode: 'answers' | 'numeric';
  /** You right and they wrong — or, in a tiebreak, your guess closer. */
  win: BattleOutcome;
  /** You wrong and they right — or, in a tiebreak, their guess closer. */
  lose: BattleOutcome;
  /** Both wrong; null in a tiebreak (both were right). */
  bothWrong: BattleOutcome | null;
  /** The defender's Goalkeeper Gloves will stop this shot before it is asked. */
  glovesWillSave: boolean;
}

/**
 * What this duel decides, seen from the player. Each answer scenario runs through the same card-aware settlement as
 * the real result (decideDuel, then movementMods), so the preview never disagrees with what happens.
 */
export function duelStakes(s: MatchState): DuelStakes {
  const active = activeCards(s);
  const attacker = s.possession.attacker;
  const defender = otherZoneSide(attacker);
  // Gloves and Tiki-Taka switch on as the question opens; while they are only revealed, count them already.
  const tiki = {
    player: s.tiki.player > 0 || active.player.includes('tiki-taka'),
    opponent: s.tiki.opponent > 0 || active.opponent.includes('tiki-taka'),
  };
  const gloves = (side: DuelSide) => s.gloves[side] || active[side].includes('goalkeeper-gloves');
  const settle = (correct: Record<DuelSide, boolean>, tiebreakWinner: DuelSide) => {
    const decision = decideDuel(s.possession, correct, active);
    const winner = decision.kind === 'numeric' ? tiebreakWinner : decision.winner;
    return resolveBattle(s.possession, winner, movementMods(s.possession, winner, active, tiki, correct));
  };
  const glovesWillSave = s.possession.zone === 'opponent' && gloves(defender) && !beatsGloves(active[attacker]);
  if (s.battleStep === 'numeric' || s.battleStep === 'numericReveal') {
    const bothRight = { player: true, opponent: true };
    return { mode: 'numeric', win: settle(bothRight, 'player'), lose: settle(bothRight, 'opponent'), bothWrong: null, glovesWillSave };
  }
  return {
    mode: 'answers',
    win: settle({ player: true, opponent: false }, 'player'),
    lose: settle({ player: false, opponent: true }, 'opponent'),
    bothWrong: settle({ player: false, opponent: false }, 'player'),
    glovesWillSave,
  };
}

/** Sabotage cards hitting `side` this duel. */
export function sabotageOn(s: MatchState, side: DuelSide): CardId[] {
  return activeCards(s)[otherZoneSide(side)].filter((id) => CARD_BY_ID[id].type === 'sabotage');
}

/** When `card` is played in this match: Second Ball is a live helpline in a Season 3 (v5) match, blind elsewhere. */
export function cardPhase(s: Pick<MatchState, 'items'>, card: CardId): CardPhase {
  return s.items && card === 'second-ball' ? 'live' : CARD_BY_ID[card].phase;
}

/** Why `side` can't play `card` right now, or null when it can. */
export function cardBlocker(s: MatchState, side: DuelSide, card: CardId, phase: CardPhase): CardBlocker | null {
  const def = CARD_BY_ID[card];
  if (!s.deck[side].includes(card)) return 'not-in-deck';
  if (RULES.energy ? s.energy[side] < def.energy : s.used[side].includes(card)) return RULES.energy ? 'no-energy' : 'used-match';
  const timing = cardPhase(s, card);
  if (timing !== phase) {
    return timing === 'live' ? 'live-only' : timing === 'reaction' ? 'reaction-only' : 'blind-only';
  }
  if (!s.cardWindow) return 'round-start-only';
  if (s.duelNo <= s.yellowThrough[side]) return 'yellow-carded';
  if (s.played[side].length > 0) return 'one-per-question';
  if (!roleAllows(def, side, s.possession)) {
    return def.role === 'attack' ? 'attack-only' : def.role === 'defend' ? 'defend-only' : 'shot-only';
  }
  if (card === 'home-advantage' && unusedCategories(s, side).length === 0) return 'no-categories';
  if (card === 'screamer' && s.possession.zone !== 'centre') return 'centre-only';
  if (card === 'bicycle-kick' && RULES.bicycle === 'comeback') {
    const diff = s.score[side] - s.score[otherZoneSide(side)];
    if (diff > 0) return 'level-or-behind';
  }
  if (card === 'super-sub' && !s.used[side].some((id) => id !== 'super-sub')) return 'nothing-to-bring-back';
  // Fog on a screen whose answer is already in would cost its price for nothing.
  if ((card === 'fog' || card === 'crowd-noise') && s.mcq && s.mcq.answers[otherZoneSide(side)] !== null) return 'they-answered';
  return null;
}

function spend(s: MatchState, side: DuelSide, card: CardId): Pick<MatchState, 'used' | 'played' | 'energy'> {
  return {
    energy: RULES.energy ? { ...s.energy, [side]: s.energy[side] - CARD_BY_ID[card].energy } : s.energy,
    used: { ...s.used, [side]: [...s.used[side], card] },
    played: { ...s.played, [side]: [...s.played[side], card] },
  };
}

// ── Categories ───────────────────────────────────────────────────────────────

// ── Draft ────────────────────────────────────────────────────────────────────

/** Bans each side makes. */
export const DRAFT_BANS = 2;
/** A record shows (and counts for a bot's ban) from this many answers. */
export const DRAFT_MIN_ANSWERED = 5;

/**
 * `side`'s bans. A match stored before the ban-only draft kept one ban per side (an id or null) and picked hands by
 * turns: read here as a list, so the rest of the engine never meets the old shape.
 */
export function draftBans(d: DraftState, side: DuelSide): string[] {
  const bans: unknown = d.bans?.[side];
  return Array.isArray(bans) ? (bans as string[]) : typeof bans === 'string' ? [bans] : [];
}

/** A draft stored by the turn-by-turn draft (before bans were lists): it is finished by a random deal. */
const legacyDraft = (d: DraftState): boolean => !Array.isArray(d.bans?.player) || !Array.isArray(d.bans?.opponent);

/** Pool categories nobody banned. */
export function draftAvailable(d: DraftState): string[] {
  const gone = new Set([...draftBans(d, 'player'), ...draftBans(d, 'opponent')]);
  return d.pool.filter((id) => !gone.has(id));
}

/** Percent right (0–100) of `side` in a category, or null below DRAFT_MIN_ANSWERED answers. */
export function draftPercent(d: DraftState, side: DuelSide, id: string): number | null {
  const stat = d.stats[side][id];
  return stat && stat[0] >= DRAFT_MIN_ANSWERED ? Math.round((100 * stat[1]) / stat[0]) : null;
}

/** `side`'s categories among `ids` with a record, best first (exact share right; more answers breaks a tie). */
export function draftRanked(d: DraftState, side: DuelSide, ids: readonly string[]): string[] {
  const rec = (id: string) => d.stats[side][id];
  return ids
    .filter((id) => (rec(id)?.[0] ?? 0) >= DRAFT_MIN_ANSWERED)
    .sort((a, b) => rec(b)[1] * rec(a)[0] - rec(a)[1] * rec(b)[0] || rec(b)[0] - rec(a)[0] || (a < b ? -1 : a > b ? 1 : 0));
}

/** `side`'s best category among `ids` by its record; null when it has no record in any. */
export function draftBest(d: DraftState, side: DuelSide, ids: readonly string[]): string | null {
  return draftRanked(d, side, ids)[0] ?? null;
}

/**
 * The deal as the screens play it: the dealt categories in the order they leave the deck, each with the side it goes
 * to — the first to `dealFirst`, then turn about. Empty before the deal.
 */
export function draftDealOrder(d: DraftState): Array<{ id: string; side: DuelSide }> {
  if (!d.hands) return [];
  const first: DuelSide = d.dealFirst ?? 'player';
  const second = otherZoneSide(first);
  const out: Array<{ id: string; side: DuelSide }> = [];
  for (let i = 0; i < Math.max(d.hands[first].length, d.hands[second].length); i += 1) {
    if (d.hands[first][i] !== undefined) out.push({ id: d.hands[first][i], side: first });
    if (d.hands[second][i] !== undefined) out.push({ id: d.hands[second][i], side: second });
  }
  return out;
}

const draftClock = (now: number) => now + DRAFT_LEAD_MS + DRAFT_BAN_MS;

/** Bans are taken once the clock runs (not in its lead-in: that is a late double tap). */
const draftOpen = (s: MatchState, now: number) => s.advanceAt !== null && now >= s.advanceAt - DRAFT_BAN_MS;

/** The bans are in (or the time is up: a side that banned fewer simply banned fewer). Nothing banned: straight to the deal. */
function draftRevealBans(s: MatchState, d: DraftState, now: number): MatchState {
  if (draftBans(d, 'player').length + draftBans(d, 'opponent').length === 0) return draftDeal(s, d, now);
  return schedule(s, { draft: { ...d, step: 'banReveal' } }, now + DRAFT_BAN_REVEAL_MS);
}

/**
 * The deal: what nobody banned, shuffled, CATEGORY_COUNT to each side (more than ten left — a ban not made, or both
 * sides banning the same category — and the last ones of the shuffle stay out). A pool too small to fill both hands
 * (a malformed one) deals at random from all of it.
 */
function draftDeal(s: MatchState, d: DraftState, now: number): MatchState {
  const left = draftAvailable(d);
  for (let i = left.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [left[i], left[j]] = [left[j], left[i]];
  }
  const dealt = left.length >= 2 * CATEGORY_COUNT ? null : dealCategories(s.categoryPool);
  const hands = dealt
    ? { player: dealt.player.map((c) => c.id), opponent: dealt.opponent.map((c) => c.id) }
    : { player: left.slice(0, CATEGORY_COUNT), opponent: left.slice(CATEGORY_COUNT, 2 * CATEGORY_COUNT) };
  return schedule(s, { draft: { ...d, step: 'deal', hands, dealFirst: 'player' } }, now + DRAFT_DEAL_MS);
}

/** The dealt hands as categories; hands that can't be read (a malformed pool) are dealt at random. */
function draftHands(pool: readonly Category[], d: DraftState): PerSide<Category[]> {
  const byId = new Map(pool.map((c) => [c.id, c]));
  const hand = (ids: readonly string[] | undefined) => (ids ?? []).flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
  const player = hand(d.hands?.player);
  const opponent = hand(d.hands?.opponent);
  return player.length === CATEGORY_COUNT && opponent.length === CATEGORY_COUNT ? { player, opponent } : dealCategories(pool);
}

function newDraft(pool: readonly string[], stats: PerSide<Record<string, DraftStat>>): DraftState {
  return { pool: [...new Set(pool)], step: 'ban', bans: both([]), hands: null, stats };
}

function advanceDraft(s: MatchState, d: DraftState, now: number): MatchState {
  const toCategories = (categories: PerSide<Category[]>, line: string) =>
    schedule(s, { stage: 'categories', categories, usedCategories: both([]), feed: log(s, line) }, now + CATEGORY_REVEAL_MS);
  // A match stored mid-way through the old turn-by-turn draft: its hands are dealt at random from what wasn't banned.
  if (legacyDraft(d)) {
    const open = new Set(draftAvailable(d));
    const pool = s.categoryPool.filter((c) => open.has(c.id));
    return toCategories(dealCategories(pool.length >= 2 * CATEGORY_COUNT ? pool : s.categoryPool), 'Categories dealt');
  }
  switch (d.step) {
    case 'ban':
      return draftRevealBans(s, d, now);
    case 'banReveal':
      return draftDeal(s, d, now);
    default:
      return toCategories(draftHands(s.categoryPool, d), 'Categories dealt');
  }
}

/** Deals each side CATEGORY_COUNT random categories — all ten different when the pool allows. */
export function dealCategories(pool: readonly Category[], random: () => number = rand): PerSide<Category[]> {
  const deck = [...pool];
  for (let i = deck.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  const player = deck.slice(0, CATEGORY_COUNT);
  const rest = deck.slice(CATEGORY_COUNT);
  // A small pool: the opponent's five may repeat some of the player's (never within one side).
  const opponent = [...rest, ...player].slice(0, CATEGORY_COUNT);
  return { player, opponent };
}

/** The side's categories it hasn't attacked with yet. */
export function unusedCategories(s: MatchState, side: DuelSide): Category[] {
  return s.categories[side].filter((category) => !s.usedCategories[side].includes(category.id));
}

/** Starts round `round`: the attacker's category pick. */
function startRound(s: MatchState, now: number, round: number, possession: Possession, lines: string[] = []): MatchState {
  return schedule(
    s,
    {
      stage: 'play',
      battleStep: 'category',
      round,
      duelInRound: 0,
      possession,
      roundCategory: null,
      mcq: null,
      numeric: null,
      outcome: null,
      outcomeNote: null,
      feed: log(s, ...lines, `Round ${round + 1}/${MATCH_ROUNDS}: ${NAMES[possession.attacker]} ${plural(possession.attacker, 'attack')}`),
    },
    now + CATEGORY_PICK_MS,
  );
}

/** Before the round's first duel: the attacker is picking its category, or the pick is being shown. */
export const roundOpening = (s: Pick<MatchState, 'battleStep'>): boolean => s.battleStep === 'category' || s.battleStep === 'categoryShown';

/** The attacker's pick (or the timeout's random one): the round's category, used up and shown to both; then the
 *  round's first duel. */
function applyCategoryPick(s: MatchState, side: DuelSide, categoryId: string | null, content: Content, now: number): MatchState {
  if (s.stage !== 'play' || s.battleStep !== 'category' || s.possession.attacker !== side) return s;
  const open = unusedCategories(s, side);
  // Out of categories (only in staged duels): any of the side's own.
  const pool = open.length > 0 ? open : s.categories[side];
  const category = categoryId ? pool.find((c) => c.id === categoryId) : pool[Math.floor(rand() * pool.length)];
  if (!category && pool.length > 0) return s;
  const picked: MatchState = {
    ...s,
    roundCategory: category ?? null,
    usedCategories: category ? { ...s.usedCategories, [side]: [...s.usedCategories[side], category.id] } : s.usedCategories,
    feed: category ? log(s, `${NAMES[side]} ${plural(side, 'attack')} with ${category.name}`) : s.feed,
  };
  // Nothing to show (a side with no categories at all): straight to the duel.
  if (!category) return startDuel(picked, content, now, { duelInRound: 0 });
  return schedule(picked, { battleStep: 'categoryShown' }, now + CATEGORY_SHOWN_MS);
}

/** The number questions that can decide the question both just got right: its own category's, never another's. */
function numericsFor(s: MatchState, content: Content): NumericItem[] {
  // A pack dealt before number questions had a category plays on as it began.
  if (!content.numerics.some((question) => question.categoryId)) return content.numerics;
  return content.numerics.filter((question) => question.categoryId === s.mcq?.question.categoryId);
}

function newNumeric(s: MatchState, content: Content, now: number): Pick<MatchState, 'numeric' | 'usedNumericIds'> {
  const numerics = numericsFor(s, content);
  const unused = numerics.filter((question) => !s.usedNumericIds.includes(question.id));
  const pool = unused.length > 0 ? unused : numerics;
  const question = pool[Math.floor(rand() * pool.length)];
  return {
    numeric: {
      key: s.seq + 1,
      question,
      guesses: both<DuelGuess>({ value: null, lockedAtMs: null }),
      startedAt: now,
      deadline: now + NUMERIC_MS,
      result: null,
    },
    usedNumericIds: unused.length > 0 ? [...s.usedNumericIds, question.id] : [question.id],
  };
}

function resolveNumeric(duel: NumericDuel): NumericDuel {
  const outcome = decideNumericDuel(duel.question.value, duel.question.precision, duel.guesses, coinFlip);
  return {
    ...duel,
    result: {
      answer: duel.question.value,
      guesses: { player: duel.guesses.player.value, opponent: duel.guesses.opponent.value },
      diffs: outcome.diffs,
      winner: outcome.winner,
      reason: outcome.reason,
    },
  };
}

// ── Duels ────────────────────────────────────────────────────────────────────

function newMcq(s: MatchState, content: Content, now: number): Pick<MatchState, 'mcq' | 'usedQuestionIds'> {
  const home = s.homeCategoryId ? [...s.categories.player, ...s.categories.opponent].find((c) => c.id === s.homeCategoryId) : undefined;
  const category = home ?? s.roundCategory ?? undefined;
  const fresh = (questions: GameQuestion[]) => questions.filter((question) => !s.usedQuestionIds.includes(question.id));
  const fromCategory = fresh(category ? content.mcqByCategory[category.id] ?? [] : []);
  // A banned category's questions stand in only when no other unused question is left anywhere in the pack.
  const banned: Array<string | undefined> = s.draft ? [...draftBans(s.draft, 'player'), ...draftBans(s.draft, 'opponent')] : [];
  const allowed = (questions: GameQuestion[]) => questions.filter((q) => !banned.includes(q.categoryId));
  const allFallback = fresh(content.fallbackMcqs);
  const otherFresh = allowed(allFallback).length > 0 ? [] : allowed(fresh(Object.values(content.mcqByCategory).flat()));
  const fallback = allowed(allFallback).length > 0 ? allowed(allFallback) : otherFresh.length > 0 ? otherFresh : allFallback;
  // Every unused question anywhere goes before a repeat: a question already revealed is an answer oracle. The last
  // resort is every question the pack holds (the pack schema guarantees 20+), never a possibly-empty fallback list.
  const anyFresh = fromCategory.length > 0 || fallback.length > 0 ? [] : fresh(Object.values(content.mcqByCategory).flat());
  const anyAtAll = Object.values(content.mcqByCategory).flat();
  const source = fromCategory.length > 0 ? fromCategory : fallback.length > 0 ? fallback : anyFresh.length > 0 ? anyFresh : anyAtAll.length > 0 ? anyAtAll : content.fallbackMcqs;
  const question = source[Math.floor(rand() * source.length)];
  return {
    mcq: {
      key: s.seq + 1,
      question,
      categoryName: category?.name ?? '',
      offCategory: fromCategory.length === 0,
      answers: both(null),
      answeredAt: both(null),
      firstMiss: both(null),
      startedAt: now,
      deadline: now + MCQ_MS,
      hidden: both([]),
      hiddenAt: both(null),
    },
    usedQuestionIds: [...s.usedQuestionIds, question.id],
  };
}

/** A fresh option order for a Shuffle Press: never the order the options came in. */
function newOrder(count: number): number[] {
  const identity = Array.from({ length: count }, (_, i) => i);
  for (let tries = 0; tries < 6; tries += 1) {
    const order = shuffled(identity);
    if (order.some((option, i) => option !== i)) return order;
  }
  return identity.map((_, i) => (i + 1) % count);
}

/**
 * A question just opened: a Shuffle Press waiting for a side lands on it now, before it is first drawn — its options
 * stay in that order for the whole question. (One that already landed stays with its question: a Swap doesn't carry it.)
 */
function landShuffles(s: MatchState, picked: Pick<MatchState, 'mcq' | 'usedQuestionIds'>): Pick<MatchState, 'mcq' | 'usedQuestionIds' | 'shuffleNext'> {
  if (!s.items || !picked.mcq) return picked;
  const due = { player: !!s.shuffleNext?.player, opponent: !!s.shuffleNext?.opponent };
  if (!due.player && !due.opponent) return picked;
  const count = picked.mcq.question.options.length;
  const order = { player: due.player ? newOrder(count) : null, opponent: due.opponent ? newOrder(count) : null };
  return { ...picked, mcq: { ...picked.mcq, order }, shuffleNext: both(false) };
}

/**
 * Ask the Fans: what the crowd answered, % per option. The shares are drawn first, whatever the answer is (one leads,
 * the rest split); then the lead goes to the right answer about seven times in ten and to a wrong one otherwise. A poll
 * therefore looks the same whether its leader is right or wrong: never certain, however decisive it looks.
 */
export function fansPoll(correct: number, count: number, random: () => number = rand): number[] {
  const weights = Array.from({ length: count }, () => 10 + random() * 25);
  const lead = weights.indexOf(Math.max(...weights));
  weights[lead] += random() * 30;
  const total = weights.reduce((a, b) => a + b, 0);
  const exact = weights.map((w) => (w / total) * 100);
  const percents = exact.map((x) => Math.floor(x));
  let rest = 100 - percents.reduce((a, b) => a + b, 0);
  for (const i of exact.map((x, i) => [x - Math.floor(x), i] as const).sort((a, b) => b[0] - a[0]).map(([, i]) => i)) {
    if (rest <= 0) break;
    percents[i] += 1;
    rest -= 1;
  }
  const shares = [...percents].sort((a, b) => b - a);
  const wrong = Array.from({ length: count }, (_, i) => i).filter((i) => i !== correct);
  const leader = random() < 0.7 ? correct : wrong[Math.floor(random() * wrong.length)];
  const others = Array.from({ length: count }, (_, i) => i).filter((i) => i !== leader);
  for (let i = others.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [others[i], others[j]] = [others[j], others[i]];
  }
  const poll = new Array<number>(count).fill(0);
  poll[leader] = shares[0];
  others.forEach((option, k) => { poll[option] = shares[k + 1]; });
  return poll;
}

// ── Penalty shootout ─────────────────────────────────────────────────────────

/** The next kick's question: from a random category of either side's, both answer it. */
function shootoutQuestion(s: MatchState, content: Content, now: number): MatchState {
  const pool = [...s.categories.player, ...s.categories.opponent];
  const roundCategory = pool.length > 0 ? pool[Math.floor(rand() * pool.length)] : null;
  const withCategory = { ...s, roundCategory, homeCategoryId: null };
  const shooter = nextShooter(s.shootout!.kicks, s.shootout!.opener);
  const mcq = landShuffles(withCategory, newMcq(withCategory, content, now));
  return schedule(
    withCategory,
    {
      ...mcq,
      battleStep: 'mcq',
      // A new duel for the scene, so every kick's shot replays.
      duelNo: s.duelNo + 1,
      possession: { attacker: shooter, zone: 'opponent' },
      played: both([]),
      choice: both(null),
      cancelled: both(false),
      shootout: { ...s.shootout!, step: 'mcq' },
    },
    mcq.mcq!.deadline,
  );
}

function advanceShootout(s: MatchState, content: Content, now: number): MatchState {
  const so = s.shootout;
  if (!so) return s;
  switch (so.step) {
    case 'intro':
      return shootoutQuestion(s, content, now);
    case 'mcq': {
      // The answers become points (Ranked 1.0's), and the bar battle plays them out.
      return schedule(s, { battleStep: 'mcqReveal', shootout: { ...so, step: 'battle' } }, now + SHOOTOUT_BATTLE_MS);
    }
    case 'battle': {
      const mcq = s.mcq!;
      const shooter = s.possession.attacker;
      const timeOf = (side: DuelSide) => (mcq.answers[side] === mcq.question.correctIndex && mcq.answeredAt[side] !== null ? mcq.answeredAt[side]! - mcq.startedAt : null);
      const pointsOf = (side: DuelSide) => answerPoints(timeOf(side) !== null, timeOf(side), MCQ_MS);
      const kick = resolveKick(shooter, { player: pointsOf('player'), opponent: pointsOf('opponent') }, { player: timeOf('player'), opponent: timeOf('opponent') });
      const kicks = [...so.kicks, kick];
      const keeper = otherZoneSide(shooter);
      const outcome: BattleOutcome =
        kick.result === 'goal'
          ? { kind: 'goal', scorer: shooter, next: { attacker: keeper, zone: 'opponent' }, roundOver: true }
          : kick.result === 'saved'
            ? { kind: 'turnover', next: { attacker: keeper, zone: 'opponent' }, roundOver: true }
            : { kind: 'bothWrong', next: { attacker: keeper, zone: 'opponent' }, roundOver: true };
      const line = `${NAMES[shooter]}: ${kick.result === 'goal' ? 'scores the penalty' : kick.result === 'saved' ? 'penalty saved' : 'penalty missed'}`;
      return schedule(
        s,
        { battleStep: 'outcome', outcome, outcomeFrom: s.possession, shootout: { ...so, kicks, step: 'kick', winner: shootoutWinner(kicks, so.opener) }, feed: log(s, line) },
        now + SHOOTOUT_KICK_MS,
      );
    }
    case 'kick': {
      if (so.winner) return schedule(s, { shootout: { ...so, step: 'done' }, feed: log(s, `${NAMES[so.winner]} ${plural(so.winner, 'win')} on penalties`) }, now + SHOOTOUT_DONE_MS);
      // Sudden death is bounded: still level after it (a whole pair taken — a match stored mid-pair finishes the pair),
      // the faster side across the shootout takes it; level on that too, the coin.
      if (so.kicks.length >= SHOOTOUT_MAX_KICKS && so.kicks.length % 2 === 0) {
        const settled = shootoutTiebreak(so.kicks) ?? { winner: coinFlip(), by: 'coin' as const };
        const how = settled.by === 'coin' ? 'on the toss of a coin' : 'on faster answers';
        return schedule(
          s,
          { shootout: { ...so, winner: settled.winner, decidedBy: settled.by, step: 'done' }, feed: log(s, `Still level — ${NAMES[settled.winner]} ${plural(settled.winner, 'win')} it ${how}`) },
          now + SHOOTOUT_DONE_MS,
        );
      }
      return shootoutQuestion(s, content, now);
    }
    case 'done':
      return schedule(s, { stage: 'fulltime', mcq: null }, null);
  }
}

/** Starts the next duel: a card window when the mode allows one, otherwise straight to the question. */
function startDuel(s: MatchState, content: Content, now: number, patch: Partial<MatchState> = {}): MatchState {
  const base: MatchState = {
    ...s,
    ...patch,
    stage: 'play',
    duelNo: s.duelNo + 1,
    choice: both(undefined),
    played: both([]),
    cancelled: both(false),
    dummyShownAs: both(null),
    homeCategoryId: null,
    numeric: null,
    mcq: null,
    outcome: null,
    outcomeNote: null,
  };
  const cardWindow = base.windowMode === 'question' || base.duelInRound === 0;
  const next = { ...base, cardWindow };
  if (!cardWindow) return afterCards(next, content, now);
  // Sides with no blind card to play skip the pick.
  const choice = { ...next.choice };
  for (const side of ['player', 'opponent'] as const) {
    const anyBlind = next.deck[side].some((card) => cardBlocker(next, side, card, 'blind') === null);
    if (!anyBlind) choice[side] = null;
  }
  if (choice.player === null && choice.opponent === null) return afterCards({ ...next, choice }, content, now);
  return schedule(next, { battleStep: 'cards', choice, mcq: null }, now + CARD_PICK_MS);
}

/** Blind cards revealed (and possibly VAR'd): apply their standing effects, then play the question. */
function afterCards(s: MatchState, content: Content, now: number): MatchState {
  const active = activeCards(s);
  const next: MatchState = { ...s, gloves: { ...s.gloves }, tiki: { ...s.tiki }, yellowThrough: { ...s.yellowThrough } };
  const notes: string[] = [];
  for (const side of ['player', 'opponent'] as const) {
    const other = otherZoneSide(side);
    if (active[side].includes('yellow-card')) next.yellowThrough[other] = s.duelNo + 1;
    if (active[side].includes('goalkeeper-gloves')) next.gloves[side] = true;
    if (active[side].includes('tiki-taka')) next.tiki[side] = TIKI_TAKA_DUELS;
    if (active[side].includes('super-sub')) {
      // The last other playstyle used comes back to be played again.
      const back = [...s.used[side]].reverse().find((id) => id !== 'super-sub');
      if (back) {
        const i = s.used[side].lastIndexOf(back);
        next.used = { ...(next.used === s.used ? { ...s.used } : next.used), [side]: s.used[side].filter((_, k) => k !== i) };
        notes.push(`Super Sub: ${CARD_BY_ID[back].name} is back`);
      }
    }
  }
  // A category override only stands while the Home Advantage that chose it is still in play (VAR can cancel it);
  // two at once cancel out and the round keeps its own category.
  const playerHome = active.player.includes('home-advantage');
  const opponentHome = active.opponent.includes('home-advantage');
  const homeOwner: DuelSide | null = playerHome === opponentHome ? null : playerHome ? 'player' : 'opponent';
  if (!homeOwner) next.homeCategoryId = null;
  if (playerHome && opponentHome) {
    notes.push('Both played Home Advantage — they cancel out');
  } else if (homeOwner) {
    // The owner picked one of their remaining categories during the reveal (Home Advantage doesn't use one up);
    // when they didn't in time, one is picked for them.
    const open = unusedCategories(s, homeOwner);
    if (!open.some((c) => c.id === next.homeCategoryId)) {
      const pick = open[Math.floor(rand() * open.length)];
      next.homeCategoryId = pick?.id ?? null;
    }
    const chosen = open.find((c) => c.id === next.homeCategoryId);
    if (chosen) notes.push(`Home Advantage: ${NAMES[homeOwner]} chose ${chosen.name}`);
  }
  for (const side of ['player', 'opponent'] as const) {
    if (s.choice[side] && BLUFF_CARDS.includes(s.choice[side]!) && !s.cancelled[side]) notes.push(`${NAMES[side]}'s card was a ${CARD_BY_ID[s.choice[side]!].name}`);
  }

  let events = s.cardEvents;
  const standing: Partial<Record<CardId, CardEffectKey>> = {
    'goalkeeper-gloves': 'gloves-on',
    'tiki-taka': 'tiki-on',
    'yellow-card': 'yellow-on',
    'floodlight-failure': 'floodlight-on',
    fog: 'fog-on',
    'muddy-pitch': 'mud-on',
  };
  for (const side of ['player', 'opponent'] as const) {
    for (const card of active[side]) {
      const effect = standing[card];
      if (effect) events = fire(events, s.duelNo, side, card, effect, 'reveal');
    }
    if (s.choice[side] && BLUFF_CARDS.includes(s.choice[side]!) && !s.cancelled[side]) events = fire(events, s.duelNo, side, s.choice[side]!, 'bluff-no-effect', 'reveal');
  }
  if (playerHome && opponentHome) {
    events = fire(events, s.duelNo, 'player', 'home-advantage', 'home-cancel-out', 'reveal', 'home-advantage');
  }
  if (s.possession.zone === 'opponent' && next.gloves[otherZoneSide(s.possession.attacker)] && active[s.possession.attacker].includes('golden-boot')) {
    events = fire(events, s.duelNo, s.possession.attacker, 'golden-boot', 'boot-beats-gloves', 'reveal', 'goalkeeper-gloves');
  }
  if (next.homeCategoryId) {
    const owner: DuelSide = playerHome ? 'player' : 'opponent';
    events = fire(events, s.duelNo, owner, 'home-advantage', 'home-category', 'reveal', undefined, { categoryId: next.homeCategoryId });
  }
  next.cardEvents = events;

  const attacker = s.possession.attacker;
  const defender = otherZoneSide(attacker);
  const shot = s.possession.zone === 'opponent';
  if (shot && next.gloves[defender] && !beatsGloves(active[attacker])) {
    next.gloves[defender] = false;
    return applyBattle({ ...next, feed: log(next, ...notes) }, defender, null, now, GLOVES_SAVE_NOTE);
  }
  const mcq = landShuffles(next, newMcq(next, content, now));
  return schedule(next, { battleStep: 'mcq', ...mcq, feed: notes.length ? log(next, ...notes) : next.feed }, mcq.mcq!.deadline);
}

/**
 * Settles a duel. `attackerCorrect` is null when no question was played (a Goalkeeper Gloves save), so cards that
 * depend on the attacker's answer (Offside Trap, a lost Long Ball) stay out of it.
 */
function applyBattle(s: MatchState, winner: DuelSide | null, correct: Record<DuelSide, boolean> | null, now: number, note?: OutcomeNote): MatchState {
  const attacker = s.possession.attacker;
  const attackerCorrect = correct ? correct[attacker] : null;
  // Rule variant: a right answer earns energy.
  if (RULES.energy && correct) {
    s = { ...s, energy: { player: Math.min(ENERGY_MAX, s.energy.player + (correct.player ? 1 : 0)), opponent: Math.min(ENERGY_MAX, s.energy.opponent + (correct.opponent ? 1 : 0)) } };
  }
  const active = activeCards(s);
  const mods = movementMods(s.possession, winner, active, { player: s.tiki.player > 0, opponent: s.tiki.opponent > 0 }, correct);
  const outcome = resolveBattle(s.possession, winner, mods);
  // Tiki-Taka runs for its owner's next duels whoever has the ball; losing one ends it.
  const tiki = { ...s.tiki };
  for (const side of ['player', 'opponent'] as const) {
    if (tiki[side] <= 0) continue;
    const lost = winner === otherZoneSide(side) || (winner === null && side === attacker);
    tiki[side] = lost ? 0 : tiki[side] - 1;
  }
  const category = s.mcq?.categoryName ?? s.roundCategory?.name ?? '';
  const nextAttacker = NAMES[outcome.next.attacker];
  const line = {
    advance: `${NAMES[attacker]} ${plural(attacker, 'move')} forward${mods.attackerSteps > 1 ? ` ${mods.attackerSteps} zones` : ''}`,
    held: `${NAMES[attacker]} ${plural(attacker, 'win')} it but the bus is parked — no ground`,
    goal: outcome.kind === 'goal' && outcome.stolen ? `STOLEN AND SCORED — ${NAMES[outcome.scorer]}` : `GOAL — ${NAMES[attacker]}`,
    turnover: `${nextAttacker} ${mods.cleanSteal ? 'stole the ball' : 'won the ball'} → ${plural(outcome.next.attacker, 'attack')} from ${pitchLabel(outcome.next)}`,
    bothWrong: `Both wrong → ${nextAttacker} ${plural(outcome.next.attacker, 'take')} over at ${pitchLabel(outcome.next)}`,
  }[outcome.kind];
  const score = outcome.kind === 'goal' ? { ...s.score, [outcome.scorer]: s.score[outcome.scorer] + 1 } : s.score;
  const cardEvents = settlementEvents(s, winner, attackerCorrect, outcome, active, tiki, note);
  return schedule(
    s,
    {
      cardEvents,
      stage: 'play',
      battleStep: 'outcome',
      outcome,
      outcomeNote: note ?? null,
      outcomeFrom: s.possession,
      lastOutcome: outcome,
      lastOutcomeNote: note ?? null,
      possession: outcome.next,
      score,
      tiki,
      feed: log(s, `R${s.round + 1} ${category}: ${note ? `${note} · ` : ''}${line}`),
    },
    now + REASON_MS + (outcome.kind === 'goal' ? (outcome.stolen ? STOLEN_GOAL_OUTCOME_MS : GOAL_OUTCOME_MS) : OUTCOME_MS),
  );
}

/** The cards that decided or moved this duel, as events for the result screen. */
function settlementEvents(
  s: MatchState,
  winner: DuelSide | null,
  attackerCorrect: boolean | null,
  outcome: BattleOutcome,
  active: ActiveCards,
  tikiAfter: PerSide<number>,
  note: OutcomeNote | undefined,
): CardEvent[] {
  const attacker = s.possession.attacker;
  const defender = otherZoneSide(attacker);
  const has = (side: DuelSide, card: CardId) => active[side].includes(card);
  const goal = outcome.kind === 'goal';
  let events = s.cardEvents;
  const add = (side: DuelSide, card: CardId, effect: CardEffectKey, against?: CardId, extra?: Pick<CardEvent, 'left'>) => {
    events = fire(events, s.duelNo, side, card, effect, 'result', against, extra);
  };
  if (note === GLOVES_SAVE_NOTE) add(defender, 'goalkeeper-gloves', 'gloves-saved');
  if (note === 'golden-boot') {
    if (has(defender, 'park-the-bus')) add(attacker, 'golden-boot', 'boot-beats-bus', 'park-the-bus');
    else add(attacker, 'golden-boot', 'boot-no-tiebreak');
  }
  if (note === 'first-touch' && winner) add(winner, 'first-touch', 'first-touch-won');
  if (note === 'long-ball-lands') add(attacker, 'long-ball', goal ? 'long-ball-goal' : 'long-ball-lands');
  if (note === 'long-ball-cut') add(attacker, 'long-ball', 'long-ball-cut');
  if (note === 'offside-trap') add(defender, 'offside-trap', 'offside-won');
  if (winner === attacker && outcome.kind !== 'held' && !has(attacker, 'long-ball')) {
    if (has(attacker, 'captains-armband')) add(attacker, 'captains-armband', goal ? 'armband-goal' : 'armband-zone');
    if (s.tiki[attacker] > 0) add(attacker, 'tiki-taka', 'tiki-zone', undefined, { left: tikiAfter[attacker] });
  }
  // A Gloves save is the defender's win too (no answers): its Counter-Attack / Tiki-Taka zone is moved, so it is named.
  if (winner === defender && winner !== null && (attackerCorrect !== null || note === GLOVES_SAVE_NOTE)) {
    if (has(defender, 'counter-attack')) add(defender, 'counter-attack', 'counter-break');
    if (s.tiki[defender] > 0) add(defender, 'tiki-taka', 'tiki-zone', undefined, { left: tikiAfter[defender] });
  }
  if (outcome.kind === 'held') {
    // The bus names the movement card it stopped, if the attacker had one.
    const stopped = (['long-ball', 'captains-armband'] as const).find((card) => has(attacker, card)) ?? (s.tiki[attacker] > 0 ? 'tiki-taka' : undefined);
    if (stopped) add(defender, 'park-the-bus', 'bus-stopped', stopped);
    else add(defender, 'park-the-bus', 'bus-no-ground');
  }
  return events;
}

function advance(s: MatchState, content: Content, now: number): MatchState {
  switch (s.stage) {
    case 'showdown':
      if (s.draft) return schedule(s, { stage: 'draft', feed: log(s, `Draft: ban ${DRAFT_BANS}`) }, draftClock(now));
      // Helplines are the same for everyone (HELPLINES): nothing to reveal, straight to the categories.
      return schedule(s, { stage: 'categories', categories: dealCategories(s.categoryPool), usedCategories: both([]), feed: log(s, 'Categories dealt') }, now + CATEGORY_REVEAL_MS);
    case 'deckReveal':
      return schedule(s, { stage: 'categories', categories: dealCategories(s.categoryPool), usedCategories: both([]), feed: log(s, 'Categories dealt') }, now + CATEGORY_REVEAL_MS);
    case 'draft':
      return s.draft ? advanceDraft(s, s.draft, now) : schedule(s, { stage: 'categories', categories: dealCategories(s.categoryPool), usedCategories: both([]) }, now + CATEGORY_REVEAL_MS);
    case 'categories':
      return schedule(s, { stage: 'lineup' }, now + LINEUP_MS);
    case 'lineup':
      return startRound(s, now + OVERLAY_IN_MS, 0, { attacker: s.kickoff, zone: 'centre' }, [`${NAMES[s.kickoff]} ${plural(s.kickoff, 'kick')} off`]);
    case 'shootout':
      return advanceShootout(s, content, now);
    case 'play':
      switch (s.battleStep) {
        case 'category':
          return applyCategoryPick(s, s.possession.attacker, null, content, now);
        case 'categoryShown':
          return startDuel(s, content, now, { duelInRound: 0 });
        case 'cards': {
          const choice = { player: s.choice.player ?? null, opponent: s.choice.opponent ?? null };
          let next: MatchState = { ...s, choice };
          const lines: string[] = [];
          for (const side of ['player', 'opponent'] as const) {
            const card = choice[side];
            if (!card) continue;
            next = { ...next, ...spend(next, side, card) };
            if (BLUFF_CARDS.includes(card)) {
              // Decks may be public, so the bluff passes for a card of its kind the bluffer still holds (any if none).
              // It must also fit the moment: no fake Golden Boot from midfield.
              const all = BLUFF_FAKES[card]!;
              const fitting = all.filter((id) => roleAllows(CARD_BY_ID[id], side, next.possession));
              const kinds = fitting.length > 0 ? fitting : all;
              const own = next.deck[side].filter((id) => kinds.includes(id) && !next.used[side].includes(id));
              const fakes = own.length > 0 ? own : kinds;
              const fake = fakes[Math.floor(rand() * fakes.length)];
              next.dummyShownAs = { ...next.dummyShownAs, [side]: fake };
              // The log shows the bluff until the VAR window has passed; the player knows their own.
              lines.push(side === 'player' ? `You played ${CARD_BY_ID[card].name} (shown as ${CARD_BY_ID[fake].name})` : `${NAMES[side]} played ${CARD_BY_ID[fake].name}`);
              continue;
            }
            lines.push(`${NAMES[side]} played ${CARD_BY_ID[card].name}`);
          }
          if (!choice.player && !choice.opponent) return afterCards(next, content, now);
          const homePick = choice.player === 'home-advantage' || choice.opponent === 'home-advantage';
          return schedule(next, { battleStep: 'reveal', feed: log(next, ...lines) }, now + (homePick ? HOME_PICK_MS : CARD_REVEAL_MS));
        }
        case 'reveal':
          return afterCards(s, content, now);
        case 'mcq': {
          // The Second Ball events held back while the question was open (they would have told on the misser).
          let events = s.cardEvents;
          for (const side of ['player', 'opponent'] as const) {
            if (s.mcq?.firstMiss[side] !== null && s.mcq?.firstMiss[side] !== undefined) {
              events = fire(events, s.duelNo, side, 'second-ball', 'second-ball-retry', 'question');
            }
          }
          return schedule(s, { battleStep: 'mcqReveal', cardEvents: events }, now + MCQ_REVEAL_MS);
        }
        case 'mcqReveal': {
          if (!s.mcq) return s;
          const correct = {
            player: s.mcq.answers.player === s.mcq.question.correctIndex,
            opponent: s.mcq.answers.opponent === s.mcq.question.correctIndex,
          };
          // A Second Ball miss whose retry ran out still counts as an answer — a wrong one.
          const mark = (side: DuelSide) =>
            s.mcq!.answers[side] === null ? (s.mcq!.firstMiss[side] !== null ? 'wrong' : null) : correct[side] ? 'correct' : 'wrong';
          const logged: MatchState = {
            ...s,
            answerLog: { player: [...s.answerLog.player, mark('player')], opponent: [...s.answerLog.opponent, mark('opponent')] },
          };
          const at = s.mcq.answeredAt;
          const faster = at.player !== null && at.opponent !== null && at.player !== at.opponent ? (at.player < at.opponent ? 'player' : 'opponent') : null;
          const decision = decideDuel(s.possession, correct, activeCards(s), faster);
          if (decision.kind === 'numeric') {
            // No unused number question left: a repeat would hand its answer to whoever remembers the reveal.
            if (!numericsFor(logged, content).some((question) => !logged.usedNumericIds.includes(question.id))) {
              return applyBattle(logged, coinFlip(), correct, now, 'out-of-numerics');
            }
            const numeric = newNumeric(logged, content, now);
            const firstTouches = activeCards(s);
            const cancelOut = firstTouches.player.includes('first-touch') && firstTouches.opponent.includes('first-touch');
            const cardEvents = cancelOut
              ? fire(s.cardEvents, s.duelNo, 'player', 'first-touch', 'first-touch-cancel-out', 'question', 'first-touch')
              : s.cardEvents;
            return schedule(logged, { battleStep: 'numeric', ...numeric, cardEvents }, numeric.numeric!.deadline);
          }
          return applyBattle(logged, decision.winner, correct, now, decision.note);
        }
        case 'numeric':
          return s.numeric ? schedule(s, { battleStep: 'numericReveal', numeric: resolveNumeric(s.numeric) }, now + NUMERIC_REVEAL_MS) : s;
        case 'numericReveal':
          // The number question only comes up when both answered right.
          return applyBattle(s, s.numeric?.result?.winner ?? null, { player: true, opponent: true }, now);
        case 'outcome': {
          // The step overlay fades back in for the next step: its clock starts once it is in (OVERLAY_IN_MS).
          if (s.outcome && !s.outcome.roundOver) return startDuel(s, content, now + OVERLAY_IN_MS, { duelInRound: s.duelInRound + 1 });
          // The ball changed hands (or went in): the next round is the other side's attack — after a steal-and-score
          // too, so both sides always get the same number of attacks.
          const round = s.round + 1;
          if (round >= MATCH_ROUNDS) {
            if (s.score.player !== s.score.opponent) return schedule(s, { stage: 'fulltime', mcq: null, numeric: null, round: MATCH_ROUNDS }, null);
            // Level at full time: penalties.
            return schedule(
              s,
              { stage: 'shootout', mcq: null, numeric: null, round: MATCH_ROUNDS, shootout: { opener: s.kickoff, kicks: [], step: 'intro', winner: null, goal: rand() < 0.5 ? 'left' : 'right' }, feed: log(s, 'Level at full time — penalties') },
              now + SHOOTOUT_INTRO_MS,
            );
          }
          return startRound(s, now + OVERLAY_IN_MS, round, s.possession);
        }
      }
      return s;
    default:
      return s;
  }
}

/** A loadout as the match uses it: the legal picks, or a random loadout when none were made. */
function matchDeck(picks: readonly CardId[]): CardId[] {
  const deck = legalDeck(picks);
  return deck.length > 0 ? deck : completeDeck([]);
}

export function reducer(s: MatchState, action: Action): MatchState {
  switch (action.type) {
    case 'RESTART': {
      const first = coinFlip();
      return schedule(
        {
          ...IDLE,
          categoryPool: action.categoryPool,
          kickoff: first,
          // Decks arrive legal from the deck screen (up to 3 within the budget): an illegal pick is dropped, and an
          // empty loadout is filled at random.
          // Season 3 (items): each side's own picks exactly — none stays none.
          deck: action.items
            ? { player: [...action.decks.player], opponent: [...action.decks.opponent] }
            : { player: matchDeck(action.decks.player), opponent: matchDeck(action.decks.opponent) },
          ...(action.items ? { items: true, shuffleNext: both(false) } : {}),
          windowMode: action.windowMode,
          energy: both(RULES.energy ? ENERGY_START : 0),
          draft: action.draft ? newDraft(action.draft.pool, action.draft.stats) : null,
        },
        { stage: 'showdown', feed: [`Coin toss: ${NAMES[first]} ${plural(first, 'kick')} off`] },
        action.now + SHOWDOWN_MS,
      );
    }
    case 'LAB_SHOOTOUT':
      return schedule(
        { ...IDLE, categoryPool: action.categoryPool, categories: dealCategories(action.categoryPool), kickoff: action.opener, score: both(2), round: MATCH_ROUNDS },
        { stage: 'shootout', shootout: { opener: action.opener, kicks: [], step: 'intro', winner: null, goal: rand() < 0.5 ? 'left' : 'right' }, feed: ['Level at full time — penalties'] },
        action.now + SHOOTOUT_INTRO_MS,
      );
    case 'RESET':
      return IDLE;
    case 'SET_WINDOW_MODE':
      return { ...s, windowMode: action.windowMode };
    case 'ADVANCE':
      return advance(s, action.content, action.now);
    case 'GUESS': {
      const duel = s.numeric;
      if (!duel || duel.result || duel.guesses[action.side].value !== null) return s;
      const guesses = { ...duel.guesses, [action.side]: { value: action.value, lockedAtMs: action.now } };
      const bothIn = guesses.player.value !== null && guesses.opponent.value !== null;
      return schedule(s, { numeric: { ...duel, guesses } }, bothIn ? action.now + BOTH_IN_HOLD_MS : s.advanceAt);
    }
    case 'ANSWER': {
      const mcq = s.mcq;
      if ((s.stage !== 'play' && s.stage !== 'shootout') || s.battleStep !== 'mcq' || !mcq || mcq.answers[action.side] !== null) return s;
      if (action.questionId !== undefined && action.questionId !== mcq.question.id) return s;
      // Time Wasting: their time ran out early.
      if (action.now > mcq.deadline - (mcq.squeeze?.[action.side] ?? 0)) return s;
      if (mcq.hidden[action.side].includes(action.index) || mcq.firstMiss[action.side] === action.index) return s;
      const wrong = action.index !== mcq.question.correctIndex;
      const secondBall = activeCards(s)[action.side].includes('second-ball') && mcq.firstMiss[action.side] === null && !mcq.retried?.[action.side];
      if (wrong && secondBall) {
        // No card event yet: the event (even its number in the sequence) would tell the other side the answer was
        // wrong while the question is still open. It fires at the reveal; the misser's own view sees firstMiss now.
        return {
          ...s,
          mcq: { ...mcq, firstMiss: { ...mcq.firstMiss, [action.side]: action.index } },
          feed: log(s, `Second Ball: ${NAMES[action.side]} ${plural(action.side, 'get')} another try`),
        };
      }
      const answers = { ...mcq.answers, [action.side]: action.index };
      const answeredAt = { ...mcq.answeredAt, [action.side]: action.now };
      const bothIn = answers.player !== null && answers.opponent !== null;
      return schedule(s, { mcq: { ...mcq, answers, answeredAt } }, bothIn ? action.now + BOTH_IN_HOLD_MS : s.advanceAt);
    }
    case 'DRAFT_BAN': {
      const d = s.draft;
      if (s.stage !== 'draft' || !d || legacyDraft(d) || d.step !== 'ban' || !draftOpen(s, action.now)) return s;
      const mine = draftBans(d, action.side);
      if (mine.length >= DRAFT_BANS || mine.includes(action.categoryId) || !d.pool.includes(action.categoryId)) return s;
      const bans = { ...d.bans, [action.side]: [...mine, action.categoryId] };
      const next = { ...s, draft: { ...d, bans } };
      return bans.player.length >= DRAFT_BANS && bans.opponent.length >= DRAFT_BANS ? draftRevealBans(next, next.draft, action.now) : next;
    }
    case 'PICK_CATEGORY':
      return applyCategoryPick(s, action.side, action.categoryId, action.content, action.now);
    case 'CHOOSE_CARD': {
      if (s.stage !== 'play' || s.battleStep !== 'cards' || s.choice[action.side] !== undefined) return s;
      if (action.card && cardBlocker(s, action.side, action.card, 'blind') !== null) return s;
      const choice = { ...s.choice, [action.side]: action.card };
      const bothIn = choice.player !== undefined && choice.opponent !== undefined;
      return schedule(s, { choice }, bothIn ? action.now + 300 : s.advanceAt);
    }
    case 'PLAY_REACTION': {
      if (reactionBlocker(s, action.side, action.card) !== null) return s;
      const target = otherZoneSide(action.side);
      const targetCard = s.choice[target]!;
      const wasted = BLUFF_CARDS.includes(targetCard);
      const verb = action.card === 'shin-pads' ? 'block' : 'cancel';
      const prefix = action.card === 'shin-pads' ? 'Shin Pads!' : 'VAR!';
      return {
        ...s,
        ...spend(s, action.side, action.card),
        cardEvents: fire(
          s.cardEvents,
          s.duelNo,
          action.side,
          action.card,
          wasted ? 'reaction-wasted' : action.card === 'shin-pads' ? 'shin-pads-blocked' : 'var-cancelled',
          'reveal',
          targetCard,
        ),
        cancelled: { ...s.cancelled, [target]: true },
        homeCategoryId: targetCard === 'home-advantage' ? null : s.homeCategoryId,
        feed: log(s, wasted
          ? `${prefix} ${NAMES[action.side]} ${plural(action.side, verb)} it — it was only a Dummy Run`
          : `${prefix} ${NAMES[action.side]} ${plural(action.side, verb)} ${CARD_BY_ID[targetCard].name}`),
      };
    }
    case 'PLAY_LIVE': {
      const mcq = s.mcq;
      if (s.stage !== 'play' || s.battleStep !== 'mcq' || !mcq || mcq.answers[action.side] !== null) return s;
      // The same clock as ANSWER: a card can't buy time a run-out answer no longer has.
      if (action.now > mcq.deadline - (mcq.squeeze?.[action.side] ?? 0)) return s;
      if (cardBlocker(s, action.side, action.card, 'live') !== null) return s;
      const liveEffect: Partial<Record<CardId, CardEffectKey>> = {
        'fifty-fifty': 'fifty-gone',
        substitution: 'substitution-new',
        'first-touch': 'first-touch-live',
        'time-wasting': 'time-wasting-live',
        fog: 'fog-on',
        'ask-the-fans': 'fans-on',
        'freeze-frame': 'freeze-on',
        'crowd-noise': 'noise-on',
        'shuffle-press': 'shuffle-on',
        'second-ball': 'second-ball-on',
      };
      const paid = {
        ...s,
        ...spend(s, action.side, action.card),
        cardEvents: fire(s.cardEvents, s.duelNo, action.side, action.card, liveEffect[action.card] ?? 'played', 'question'),
        feed: log(s, `${NAMES[action.side]} played ${CARD_BY_ID[action.card].name}`),
      };
      if (action.card === 'fifty-fifty') {
        const wrong = mcq.question.options.map((_, i) => i).filter((i) => i !== mcq.question.correctIndex && i !== mcq.firstMiss[action.side]);
        const hidden = shuffled(wrong).slice(0, 2);
        return {
          ...paid,
          mcq: { ...mcq, hidden: { ...mcq.hidden, [action.side]: hidden }, hiddenAt: { ...mcq.hiddenAt, [action.side]: action.now } },
        };
      }
      if (action.card === 'time-wasting') {
        const other = otherZoneSide(action.side);
        return { ...paid, mcq: { ...mcq, squeeze: { ...(mcq.squeeze ?? both(0)), [other]: 5000 } } };
      }
      if (action.card === 'substitution') {
        // The new question starts both sides fresh (newMcq resets firstMiss): any Second Ball miss on the old
        // question is void — it is never asked again, so there is nothing to reveal and nothing to leak. A Second Ball
        // retry already spent there stays spent (Season 3: one retry per Second Ball).
        const swapped = landShuffles(paid, newMcq(paid, action.content, action.now));
        const spent = { player: mcq.firstMiss.player !== null || !!mcq.retried?.player, opponent: mcq.firstMiss.opponent !== null || !!mcq.retried?.opponent };
        const retried = s.items && (spent.player || spent.opponent) ? { retried: spent } : {};
        return schedule(paid, { ...swapped, mcq: { ...swapped.mcq!, startedAt: mcq.startedAt, ...retried } }, swapped.mcq!.deadline);
      }
      if (action.card === 'ask-the-fans') {
        const poll = fansPoll(mcq.question.correctIndex, mcq.question.options.length);
        return { ...paid, mcq: { ...mcq, fans: { ...(mcq.fans ?? both<number[] | null>(null)), [action.side]: poll } } };
      }
      if (action.card === 'freeze-frame') {
        // Your clock gets FREEZE_MS more; the other side's stays where it was (the shared deadline moves, and so
        // does their squeeze).
        const other = otherZoneSide(action.side);
        const squeeze = mcq.squeeze ?? both(0);
        const frozen: Mcq = { ...mcq, deadline: mcq.deadline + FREEZE_MS, extended: (mcq.extended ?? 0) + FREEZE_MS, squeeze: { ...squeeze, [other]: squeeze[other] + FREEZE_MS } };
        return schedule(paid, { mcq: frozen }, s.advanceAt === mcq.deadline ? frozen.deadline : s.advanceAt);
      }
      if (action.card === 'crowd-noise') {
        const other = otherZoneSide(action.side);
        return { ...paid, mcq: { ...mcq, noiseUntil: { ...(mcq.noiseUntil ?? both<number | null>(null)), [other]: action.now + NOISE_MS } } };
      }
      if (action.card === 'shuffle-press') {
        // It lands on their next question (landShuffles); one left waiting when the match ends was never used.
        const other = otherZoneSide(action.side);
        return { ...paid, shuffleNext: { ...(s.shuffleNext ?? both(false)), [other]: true } };
      }
      return paid;
    }
    case 'LAB_DUEL': {
      // A duel mid-match: categories dealt, the attacker's first one in play.
      const categories = dealCategories(action.categoryPool);
      const roundCategory = categories[action.possession.attacker][0] ?? null;
      const staged: MatchState = {
        ...IDLE,
        categoryPool: action.categoryPool,
        categories,
        usedCategories: { ...both<string[]>([]), [action.possession.attacker]: roundCategory ? [roundCategory.id] : [] },
        roundCategory,
        windowMode: 'question',
        deck: action.decks,
              feed: ['Card Lab'],
      };
      return startDuel(staged, action.content, action.now, { round: 0, duelInRound: 0, possession: action.possession });
    }
    case 'CHOOSE_HOME_CATEGORY': {
      const side = action.side ?? 'player';
      if (s.battleStep !== 'reveal' || s.choice[side] !== 'home-advantage' || s.cancelled[side]) return s;
      if (!unusedCategories(s, side).some((category) => category.id === action.categoryId)) return s;
      return { ...s, homeCategoryId: action.categoryId };
    }
    default:
      // An action this engine doesn't know (e.g. from a page hot-reloaded mid-match) must never drop the state.
      return s;
  }
}
