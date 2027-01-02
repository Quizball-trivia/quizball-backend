import type { Auction2ManagerCard } from './auction2.managers.js';
import type {
  AuctionTactic,
  AuctionFootballer,
  AuctionPlayer,
  FormationName,
  PositionGroup,
} from '../auction.types.js';
import type { AuctionBidState, AuctionMatchOrigin } from '../auction-match-state.js';

export type Auction2Phase =
  | 'created'
  /** A lot is open and the clock is running. */
  | 'bidding'
  /** The lot is settled (sold, assigned or unsold) and on screen before the next one. */
  | 'lot_result'
  /** Every squad is complete; managers choose a tactic before the league is played. */
  | 'tactics'
  /** Every squad is complete; the league and final are computed and being shown. */
  | 'tournament'
  | 'finished';

/** How a lot ended. */
export type Auction2LotResolution =
  /** Won on the clock by the highest bidder. */
  | 'sold'
  /** Given at the minimum price: only one manager needed the position, or the table kept passing. */
  | 'assigned'
  /** Nobody bid: the managers who needed the position paid the penalty and the card goes back. */
  | 'unsold';

export interface Auction2Penalty {
  seatId: string;
  amount: number;
}

/** What a lot is for: a line of the squad, or the manager. */
export type Auction2LotPosition = PositionGroup | 'MGR';

export type Auction2DealRegion = 'europe' | 'south_america' | 'north_america' | 'africa' | 'asia' | 'oceania';

/** One very general thing about the mystery player; the client words it. */
export type Auction2DealClue =
  | { kind: 'region'; value: Auction2DealRegion }
  /** The decade he was born in: 1980. */
  | { kind: 'born'; value: number }
  | { kind: 'position'; value: import('./auction2.positions.js').Auction2Position }
  | { kind: 'career'; value: 'playing' | 'retired' };

export type Auction2DealPick = 'named' | 'mystery';

/** The two cards the last manager of a line chooses between (auction2.last-deal.ts). */
export interface Auction2LastDeal {
  seatId: string;
  named: { footballer: AuctionFootballer; price: number };
  /** Who he is never leaves the server while the lot is open. */
  mystery: { footballer: AuctionFootballer; price: number; clues: Auction2DealClue[] };
  pick?: Auction2DealPick;
}

export interface Auction2LotState {
  lotId: string;
  lotIndex: number;
  positionGroup: Auction2LotPosition;
  /** Set on a manager lot. `footballer` then only carries his name and picture. */
  manager?: Auction2ManagerCard;
  footballer: AuctionFootballer;
  /** Seats that still needed this position when the lot opened. */
  eligibleSeatIds: string[];
  /** Eligible seats that dropped out, by choice or because they could no longer afford a raise. */
  outSeatIds: string[];
  bids: AuctionBidState[];
  highestBidderSeatId: string | null;
  highestBid: number;
  /** Deadline of the open clock; null once the lot is settled. */
  clockEndsAt: string | null;
  /** How long the clock now running was when it started (the opening clock, the raise clock or the duel clock). */
  clockMs?: number;
  /** Seats out of the lot because the price passed what they may bid, not because they folded. */
  pricedOutSeatIds?: string[];
  /** The silent auction: when the announcement is over and the numbers can be written. */
  silentFrom?: string;
  /** The number each manager has written, by seat (0: he wants no part of it). Never leaves the server while the lot is open. */
  sealed?: Record<string, { amount: number; at: string }>;
  /** The last deal: one manager left in the line, choosing between two cards. `footballer` is the one he sees until he has chosen. */
  deal?: Auction2LastDeal;
  resolution: Auction2LotResolution | null;
  winnerSeatId: string | null;
  winningBid: number;
  /** What each manager paid when the lot went unsold (seats at their reserve pay nothing). */
  penalties: Auction2Penalty[];
  startedAt: string;
  updatedAt: string;
}

export interface Auction2Goal {
  minute: number;
  seatId: string;
  /** The scorer's footballer id; null when the squad slot was an academy filler. */
  footballerId: string | null;
  scorerName: string;
  how?: 'open_play' | 'penalty' | 'free_kick' | 'corner' | 'long_shot';
  assistId?: string | null;
  assistName?: string | null;
  /** The goal went to a video review and stood. */
  var?: boolean;
  /** What the review looked at before letting it stand. */
  reason?: 'offside' | 'handball' | 'foul';
  /** A goalkeeper who came up for a last-minute corner and scored. */
  keeperUp?: boolean;
  /** Minutes into added time, when `minute` is 45 or 90. */
  extra?: number;
  /** Put in by a player of the conceding side: `footballerId` is his, `seatId` still the side that gets the goal. */
  ownGoal?: boolean;
  deflected?: boolean;
  style?: Auction2GoalStyle;
  /** Chance engine only: his side's tactic had the better of the other's, and this goal is what it is played for. */
  tactic?: Exclude<AuctionTactic, 'manager'>;
}

/** What made a goal special, or scrappy. Spectacular ones need a good midfielder or forward. */
export type Auction2GoalStyle = 'bicycle' | 'solo' | 'chip' | 'screamer' | 'volley' | 'curler' | 'panenka' | 'top_corner' | 'header' | 'keeper_error' | 'scramble';

/** A sending-off: decided before the score, which it weakens. */
export interface Auction2RedCard {
  seatId: string;
  footballerId: string;
  name: string;
  minute: number;
  /** A second yellow rather than a straight red. */
  second: boolean;
}

/** One moment of a match, for the pitch animation and the commentary line. `seatId` is the side it belongs to. */
export interface Auction2MatchEvent {
  minute: number;
  seatId: string;
  /** 'disallowed': the ball went in, the video review ruled it out. It never counts on the scoreboard. */
  type: 'goal' | 'save' | 'miss' | 'block' | 'woodwork' | 'corner' | 'offside' | 'yellow' | 'disallowed' | 'red';
  /** A red card that was a second yellow. */
  second?: boolean;
  /** Minutes into added time, when `minute` is 45 or 90. */
  extra?: number;
  ownGoal?: boolean;
  deflected?: boolean;
  style?: Auction2GoalStyle;
  /** Why a disallowed goal was ruled out. */
  reason?: 'offside' | 'handball' | 'foul';
  /** A goal that went to a video review and stood. */
  var?: boolean;
  /** A goalkeeper who came up for a last-minute corner and scored. */
  keeperUp?: boolean;
  /** Where a goal or a chance came from. */
  how?: 'open_play' | 'penalty' | 'free_kick' | 'corner' | 'long_shot';
  /** Chance engine only: what kind of open-play chance it was, and the flank it came down (none: the middle). */
  kind?: 'through_ball' | 'box' | 'cutback' | 'cross';
  channel?: 'left' | 'right';
  /** A goal the side's tactic made: see Auction2Goal. */
  tactic?: Exclude<AuctionTactic, 'manager'>;
  playerId: string | null;
  playerName: string;
  /** The assist for a goal; the goalkeeper for a save. */
  otherId?: string | null;
  otherName?: string;
}

export interface Auction2MatchStats {
  possession: number;
  shots: number;
  shotsOnTarget: number;
  corners: number;
  fouls: number;
  yellowCards: number;
  offsides: number;
  saves: number;
  /** Expected goals from the chances created, to one decimal. */
  expectedGoals: number;
  bigChances: number;
  passes: number;
  /** Per cent of passes completed. */
  passAccuracy: number;
  tackles: number;
  redCards: number;
}

/** Bookmaker-style decimal prices for a fixture, worked out before it is played: for show only, nothing is staked. */
export interface Auction2Odds {
  home: number;
  draw: number;
  away: number;
  bothScore: number;
  bothScoreNo: number;
}

/** One player's match: his mark out of ten and what he did. */
export interface Auction2PlayerMatch {
  seatId: string;
  footballerId: string;
  name: string;
  positionGroup: PositionGroup;
  rating: number;
  goals: number;
  assists: number;
  saves: number;
  cleanSheet: boolean;
}

export interface Auction2ShootoutKick {
  round: number;
  seatId: string;
  playerId: string | null;
  playerName: string;
  scored: boolean;
}

export interface Auction2AwardRow {
  seatId: string;
  footballerId: string;
  name: string;
  positionGroup: PositionGroup;
  games: number;
  goals: number;
  assists: number;
  saves: number;
  cleanSheets: number;
  averageRating: number;
}

export interface Auction2Awards {
  mvp: Auction2AwardRow | null;
  topScorer: Auction2AwardRow | null;
  topAssister: Auction2AwardRow | null;
  goldenGlove: Auction2AwardRow | null;
  /** Everyone who played, best average first. */
  players: Auction2AwardRow[];
}

export interface Auction2Fixture {
  fixtureId: string;
  stage: 'league' | 'semi' | 'final';
  /** 1-based league matchday; 0 for a semi-final and the final. */
  matchday: number;
  homeSeatId: string;
  awaySeatId: string;
  homeGoals: number;
  awayGoals: number;
  goals: Auction2Goal[];
  /** Shootout score, knockout games only (semi-finals and the final), when the 90 minutes ended level. */
  penalties: { home: number; away: number } | null;
  winnerSeatId: string | null;
  /** What each side played in this match. Only on a match that is told in full. */
  tactics?: { home: AuctionTactic; away: AuctionTactic };
  /** The match as it unfolded: chances, corners, cards and the goals, in order. */
  events?: Auction2MatchEvent[];
  stats?: { home: Auction2MatchStats; away: Auction2MatchStats };
  odds?: Auction2Odds;
  /** Added time shown at the end of each half. */
  addedTime?: [number, number];
  /** Footballers who scored in their side's previous match: likelier to score again. */
  inForm?: string[];
  players?: Auction2PlayerMatch[];
  manOfTheMatchId?: string | null;
  /** Final only, when it went to penalties: every kick in order. */
  shootout?: Auction2ShootoutKick[];
  /** A match with a half-time break: the score and the numbers when it was reached. */
  atBreak?: { home: number; away: number; stats: { home: Auction2MatchStats; away: Auction2MatchStats } };
  /** What each side played after the break, once the managers have chosen and the second half has been played. */
  secondHalfTactics?: { home: AuctionTactic; away: AuctionTactic };
  /** Sent out while the second half has still to be decided: only the first is told here. */
  firstHalfOnly?: true;
  /** What its first half was played from. Never leaves the server. */
  seed?: string;
}

export interface Auction2TableRow {
  seatId: string;
  played: number;
  won: number;
  drawn: number;
  lost: number;
  goalsFor: number;
  goalsAgainst: number;
  points: number;
  position: number;
}

export interface Auction2TeamStrength {
  seatId: string;
  gk: number;
  def: number;
  mid: number;
  att: number;
  overall: number;
}

export interface Auction2Tournament {
  seed: string;
  teams: Auction2TeamStrength[];
  /** League fixtures in playing order (matchday 1, 2, 3). */
  league: Auction2Fixture[];
  table: Auction2TableRow[];
  /** Five or six managers: 1st v 4th and 2nd v 3rd after the league, the winners to the final. Absent otherwise. */
  semis?: Auction2Fixture[];
  final: Auction2Fixture;
  championSeatId: string;
  awards?: Auction2Awards;
  /** Each seat's chance to win the title, in whole percent, from simulations run when the league started (never a result). */
  titleChances?: Record<string, number>;
}

export interface Auction2Ranking {
  seatId: string;
  userId?: string | null;
  isBot: boolean;
  displayName: string;
  /** 1 champion, 2 beaten finalist, then beaten semi-finalists and the rest by league position. */
  rank: number;
  leaguePosition: number;
  points: number;
  teamOverall: number;
  budgetRemaining: number;
  forfeited: boolean;
}

export interface Auction2MatchCategory {
  id: string;
  slug: string;
  /** Display name per locale; "en" is the fallback. */
  title: Record<string, string>;
  /**
   * A drawn pack (ranked, practice): the slugs of every pack the draw was made from, this one included. The reel on
   * the client spins through these, so it never shows a pack this table could not have been dealt. Absent on a
   * friendly table (the host chose) and on matches made before 2026-12-24.
   */
  drawnFrom?: string[];
}

/**
 * The table settles its pack: one pack more than the managers in `order` (everybody at a table of up to four, four drawn
 * ones at a bigger table), each of them blocks one in his turn, the one left is played.
 * Over once there is a block for every place in `order`; it stays in the state, so the table can be shown who blocked what.
 */
export interface Auction2PackDraft {
  /** `managers`: the pack has a manager for every seat (never sent out). */
  packs: { id: string; slug: string; title: Record<string, string>; managers: boolean }[];
  /** Seat ids in the order they block. */
  order: string[];
  bans: { seatId: string; slug: string }[];
  /** The clock of the turn now being played. */
  turnStartsAt: string;
  turnEndsAt: string;
}

export interface Auction2MatchState {
  matchId: string;
  version: number;
  locale?: 'en' | 'ka' | 'es' | 'tr' | 'ru' | 'pt' | 'de' | 'fr' | 'el' | 'it' | 'id' | 'ar';
  origin?: AuctionMatchOrigin;
  sourceLobbyId?: string;
  /** Admitted to the rank layer when it was created: it plays on to its end and its outcome is rated. */
  rated?: true;
  /** The category every lot of this match is drawn from. */
  category?: Auction2MatchCategory | null;
  /** How the table settled its pack (ranked, and a friendly table whose host chose none). While it is open `category` is only a stand-in. Absent: a pack chosen by the host, or drawn. */
  packDraft?: Auction2PackDraft;
  /**
   * Cards the people at this table were dealt in their last matches (`dealKeyOf`), written down when the match was
   * made: its deck is dealt around them, the same way every time the pool is rebuilt. Absent: nothing to deal around.
   */
  avoidCardKeys?: string[];
  /** The rule its deck is dealt by (`AUCTION2_DECK_RULE` when it was made). Absent: a match from before the rules were numbered, rule 1. */
  deckRule?: import('./auction2.packs.js').Auction2DeckRule;
  /** How good its players are, where the pack is weaker than most; written with the first lot, read by the bots only. */
  packLevel?: import('./auction2.packs.js').Auction2PackLevel;
  phase: Auction2Phase;
  formation: FormationName;
  seats: AuctionPlayer[];
  currentLot: Auction2LotState | null;
  completedLots: Auction2LotState[];
  /** Every card that has been put up, sold or not. */
  usedCardIds: string[];
  /** Cards that went unsold and can be offered again once the unseen ones run out. */
  unsoldCardIds: string[];
  /** No-bid lots in a row; reset by any sale. */
  consecutiveUnsold: number;
  /**
   * Seats that can no longer pay the no-bid penalty, in the order they got there. A lot nobody bids for goes
   * to the first of them who needs it.
   */
  cannotPassOrder?: string[];
  /** A friendly table's own bid clock (the host's setting). Absent: the default clock. */
  bidClockMs?: number;
  /** A friendly table's tournament format (the host's setting). Absent: the default for its size (ranked always). */
  format?: { rounds: 1 | 2; semis: boolean };
  /** The clock after a lot's first bid. Absent (matches from before 2026-12-20, friendly ones from before 2027-01-02): the opening clock. */
  raiseClockMs?: number;
  /** The clock once only two managers are left in a lot. Absent (matches from before 2026-12-24, friendly ones from before 2027-01-02): the raise clock. */
  duelClockMs?: number;
  /** The timetable this match's league is shown to, written when the league starts. Absent: see auction2TimelineOf. */
  timeline?: import('./auction2.constants.js').Auction2Timeline;
  /**
   * What the table can see of the pack: how many players of each line have not been put up yet. The lots to come
   * are not shown.
   */
  market?: Auction2Market;
  /**
   * The silent auctions of this match (ranked always, a friendly table unless its host turned them off). `plan`: the lines they
   * were drawn for and how far into each (a share of its signings); `held`: those that have been.
   */
  silent?: { plan: { line: PositionGroup; at: number }[]; held: { line: PositionGroup; lotIndex: number }[] };
  /** The last manager of a line chooses between two cards. Absent (matches from before it): he is handed whoever comes up. */
  lastDeal?: true;
  /** The league and the final are played chance by chance (auction2.match-engine.ts). Absent: by the score model of the line averages. */
  chanceEngine?: true;
  /** A friendly table's host: he sets how fast the league plays. */
  hostUserId?: string;
  /** A friendly table: whether its host wants the January transfer window. Absent on friendly matches from before 2027-01-02, which all had one. */
  transfers?: boolean;
  /** A friendly table of up to four: the managers are introduced until then, and the clocks before the first lot start after it. */
  introEndsAt?: string;
  tournament: Auction2Tournament | null;
  /** When the first lot opens: the end of the pre-match showdown and countdown. */
  firstLotAt?: string | null;
  /** While `phase` is 'tactics': when the league starts whether or not everyone is ready. */
  tacticsEndsAt?: string | null;
  /** When the league started playing on every screen; the replay is timed from here. */
  tournamentStartedAt?: string | null;
  /** Every team talk has closed: what is left of the tournament has been played with the tactics chosen. */
  tournamentRevised?: boolean;
  /** How many team talks have closed so far. After each, the matches still to come were played again. */
  tournamentRevisions?: number;
  /** The January transfer window between the two rounds of a home-and-away league (auction2.transfers.ts). */
  transferWindow?: import('./auction2.transfers.js').Auction2TransferWindow;
  rankings: Auction2Ranking[] | null;
  createdAt: string;
  updatedAt: string;
}

export interface Auction2Market {
  left: Record<PositionGroup, number>;
  /** Always empty: the lots to come are not shown. Kept so a client that reads it does not break. */
  nextUp: { name: string; positionGroup: PositionGroup; position: string | null; imageUrl: string | null }[];
  /** The line that follows once this one is bought ('MGR': the managers); null when nothing follows. */
  nextLine: Auction2LotPosition | null;
}

export type Auction2CardPool = Partial<Record<PositionGroup, readonly AuctionFootballer[]>> & {
  /** Managers for the last lots; a match auctions them only when there is one for every seat. */
  managers?: readonly Auction2ManagerCard[];
  /**
   * For a match dealt a deck: the rest of the pack, per position, in the order this match would draw it.
   * When the table has passed on so many players that a line's deck is spent, the next lots come from here.
   */
  reserve?: Partial<Record<PositionGroup, readonly AuctionFootballer[]>>;
};
