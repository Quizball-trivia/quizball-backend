import type { SeatMoments } from '../moments/moments.constants.js';
import type { Flair } from '../badges/badges.flair.js';
import type { AuctionBotProfile } from '../../realtime/services/auction-bot-profile.js';

export type { AuctionBotProfile };

export type PositionGroup = 'GK' | 'DEF' | 'MID' | 'FWD';
// '4-3-3' is the Auction 2.0 shape (11-a-side); '2-2-2' is the legacy 7-a-side one.
export type FormationName = '2-2-2' | '4-3-3' | '4-4-2' | '3-5-2' | '4-2-3-1' | '4-5-1' | '3-4-3' | '5-3-2' | '4-1-2-1-2' | '5-4-1';
/** Auction 2.0: how a manager sets his side up for the league. */
/** 'manager': Auction 2.0 only, the style of the manager the seat bought. */
export type AuctionTactic = 'balanced' | 'counter' | 'aggressive' | 'manager';

export type PositionNeeds = Record<PositionGroup, number>;

export interface AuctionFormationRow {
  pos: PositionGroup;
  count: number;
}

export interface AuctionFormation {
  name: FormationName;
  required: PositionNeeds;
  rows: readonly AuctionFormationRow[];
}

/**
 * One season of a player's career, served anonymised during bidding as the
 * "scouting snapshot" (replaces text clues when available). Field names match
 * the web client's SeasonSnapshot 1:1.
 */
export interface AuctionSeasonSnapshot {
  season: string;
  league: string;
  age: number | null;
  apps: number;
  goals: number;
  assists?: number;
  cleanSheets?: number;
  conceded?: number;
  valueEur: number;
}

/**
 * Where a lot's opening price came from, so the client can label it after the
 * reveal instead of showing an unexplained number.
 * - `scout_season`: the scout season's own market value (the card's value row).
 * - `market_history`: another real Transfermarkt valuation of the player; the
 *   scout value was rejected as a guaranteed-loss opening (see
 *   attachSeasonSnapshots). `season` is derived from the valuation date.
 * - `estimate`: the pricing view's last-resort half-of-current-value formula.
 * Revealed with the player only: pre-reveal it would tell bidders the scout
 * value exceeded 90% of the hidden value, i.e. that the player declined.
 */
export interface AuctionStartingPriceOrigin {
  source: 'scout_season' | 'market_history' | 'estimate';
  /** Season label ("2017/18"), or null when it is unknown / an estimate. */
  season: string | null;
  /** ISO date of the underlying valuation, when known (market_history only). */
  valuationDate?: string | null;
}

export interface AuctionFootballer {
  id: string;
  clueCardId?: string;
  name: string;
  positionGroup: PositionGroup;
  trueValue: number;
  /**
   * Auction 2.0 match rating (50–99). Hidden from clients until the lot is
   * sold; it is what the simulated league is played on.
   */
  rating?: number;
  startingPrice: number;
  startingPriceOrigin?: AuctionStartingPriceOrigin;
  clues?: readonly string[];
  /** Same steps as `clues`, per content locale, so every seat reads the text hints in its own language. */
  cluesByLocale?: Partial<Record<'en' | 'ka' | 'es' | 'tr' | 'ru' | 'pt' | 'de' | 'fr' | 'el' | 'it' | 'id' | 'ar', readonly string[]>>;
  imageUrl?: string | null;
  currentClub?: string | null;
  nationality?: string | null;
  /** Competition the player's club plays in — a chemistry dimension. */
  league?: string | null;
  /** Auction 2.0: the exact position he is known for, and others he also plays. Unset: at home anywhere in his line. */
  position?: import('./v2/auction2.positions.js').Auction2Position | null;
  altPositions?: readonly import('./v2/auction2.positions.js').Auction2Position[];
  /**
   * Auction 2.0: where the manager stood him in his own lineup, and what that costs him in rating points.
   * Unset: his line is laid out for him, as many players at home as possible.
   */
  placed?: { slotIndex: number; slot: import('./v2/auction2.positions.js').Auction2Position; penalty: number };
  /** Auction 2.0: what kind of player he is (auction2.player-types.ts). Unset: all-round. */
  playerType?: import('./v2/auction2.player-types.js').Auction2PlayerType | null;
  /** Auction 2.0: which version of the player this card is: at his peak, or as he is today. */
  version?: 'prime' | 'today' | null;
  /** Auction 2.0, for the last deal's clues; neither leaves the server. */
  bornYear?: number;
  stillPlaying?: boolean;
  /**
   * Career seasons, chronological. First entry = the anonymised clue season;
   * last entry = the scoring season, whose valueEur is forced equal to
   * trueValue so client-side profit math agrees with the server ranking.
   */
  snapshots?: readonly AuctionSeasonSnapshot[];
}

export type AuctionTeamSlots = Record<PositionGroup, AuctionFootballer[]>;

export interface AuctionTeam {
  formation: AuctionFormation;
  slots: AuctionTeamSlots;
}

export interface AuctionSeatCard { country: string | null; clubId: string | null; flair: Flair | null }

export interface AuctionPlayer {
  seatId: string;
  userId?: string | null;
  displayName: string;
  avatarUrl?: string | null;
  /**
   * Real user's layered avatar (passed through to the client as-is for opponent
   * rendering). Null for bots — the client generates a random avatar for those.
   */
  ballId?: string;
  avatarCustomization?: unknown | null;
  /**
   * Ranked identity for the showdown/lineup cards: humans get their real
   * tier + RP; bots get a fabricated-but-stable pair (players must never be
   * able to tell a seat is a bot from its card).
   */
  country?: string | null;
  favoriteClub?: string | null;
  tier?: string | null;
  rp?: number | null;
  /** Season 3, Auction 2.0: what its card on the versus screen shows besides (bots the same as people). */
  card?: AuctionSeatCard;
  isBot: boolean;
  /** Auction 2.0: chosen before the league; absent means balanced. */
  tactic?: AuctionTactic;
  /** Auction 2.0: the manager has confirmed his tactic. */
  tacticReady?: boolean;
  /** Auction 2.0: the emotes he has bought, read when the table formed. Only he is told. */
  emotes?: string[];
  /** Auction 2.0: what he plays when he wins a player, scores or lifts the trophy, read when the table formed. Everybody is told. */
  moments?: SeatMoments;
  /** Auction 2.0: he walked away from the replay of the league; the match is no longer his to come back to. */
  leftReplay?: boolean;
  /** Auction 2.0: `forfeited` because he quit, not because he was gone too long. */
  quit?: boolean;
  /** Auction 2.0: his connection is gone since then (ISO). His seat folds for him until he is back; cleared when he returns. */
  awaySince?: string;
  /** Auction 2.0: presence generation observed when the seat was marked away (fences stale away marks against reconnects). */
  awayPresenceGen?: number;
  /** Auction 2.0: this match auctions managers and the seat has yet to get one unless `manager` is set. */
  needsManager?: boolean;
  /** Auction 2.0: the manager the seat bought. `style` is a key of AUCTION2_MANAGER_STYLES. */
  manager?: { id: string; name: string; imageUrl?: string | null; style: string } | null;
  /** Auction 2.0: the tactic picked in the mid-league change window; it takes effect when the window closes. */
  nextTactic?: AuctionTactic;
  /**
   * Auction 2.0: the lineup this manager set after the auction (any shape, any player in any slot), kept aside
   * and unseen by the others until the league starts. `order` is one footballer id per slot of the shape:
   * the goalkeeper's, then each line left to right, defence first.
   */
  lineup?: { formation: FormationName; order: string[] };
  /** Auction 2.0: the formation is locked in; the first lot opens early once every manager's is. */
  formationReady?: boolean;
  /** Account-less friend-room guest: no coins / AP, never a ranked identity. */
  isGuest?: boolean;
  /**
   * The budget this seat STARTED with. Ranking reconstructs spend from it, so
   * a state created under an older economy (e.g. the €1B era) keeps scoring
   * correctly after a deploy changes STARTING_BUDGET. Absent on legacy states.
   */
  startingBudget?: number;
  /**
   * Bidding personality for a PERSISTENT roster bot, copied onto the seat at
   * seating time so the decision function stays pure and the match's behaviour is
   * pinned for its whole life (a roster refresh mid-match cannot alter it).
   * Absent for humans and for ephemeral bots, which use the legacy heuristic.
   *
   * SERVER-ONLY: stripped by toPublicAuctionMatchState — never sent to clients,
   * which must not be able to tell a bot seat from a human one.
   */
  botProfile?: AuctionBotProfile | null;
  budget: number;
  team: AuctionTeam;
  isEliminated: boolean;
  /**
   * Player quit / disconnect-forfeited out of the match (distinct from honest
   * budget elimination, which also sets isEliminated). Forfeiters always rank
   * below every non-forfeiter and never receive coin rewards.
   */
  forfeited?: boolean;
  /**
   * Auction 2.0, ranked: its manager left and a bot plays the seat on with the same squad and budget. Always set
   * together with `forfeited`, which still ranks the seat below everyone who stayed. Public: the table is told.
   */
  botTakeover?: true;
}

export interface AuctionBidValidationInput {
  amount: number;
  budget: number;
  emptySlots: number;
  startingPrice: number;
  highestBid?: number | null;
}

export interface AuctionPlayerRanking {
  seatId: string;
  userId?: string | null;
  isBot: boolean;
  displayName: string;
  rank: number;
  isComplete: boolean;
  totalTrueValue: number;
  /** Squad chemistry total (0…MAX_SQUAD_CHEMISTRY). */
  chemistry: number;
  /** Squad value minus what was spent (later-season "sell" value − amount paid).
   *  Can be negative. */
  profit: number;
  /** Profit scaled by chemistry — the score players are RANKED on. */
  adjustedProfit: number;
  budgetRemaining: number;
  player: AuctionPlayer;
}
