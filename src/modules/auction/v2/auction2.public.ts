import { auctionFriendAction } from '../auction-match-state.js';
import { plannedTransferMatchday, type Auction2TransferDeal, type Auction2TransferOffer } from './auction2.transfers.js';
import { getEmptySlots } from '../auction-rules.js';
import type { AuctionFootballer, AuctionPlayer, AuctionTactic, FormationName, PositionGroup } from '../auction.types.js';
import {
  AUCTION2_BID_CLOCK_MS,
  AUCTION2_BID_STEP,
  AUCTION2_MIN_PLAYER_COST,
  AUCTION2_FORMATION,
  auction2TimelineOf,
  type Auction2Timeline,
} from './auction2.constants.js';
import type { Auction2PlayerType } from './auction2.player-types.js';
import { arrangeLine, slotsOf, type Auction2Position } from './auction2.positions.js';
import { nextHalfTime } from './auction2.engine.js';
import { packDraftOpen, packDraftSeat } from './auction2.pack-draft.js';
import { emptySlotsOf, hostSeatOf, isVacant, maxBidFor, minBidFor } from './auction2.rules.js';
import type {
  Auction2Fixture,
  Auction2DealClue,
  Auction2DealPick,
  Auction2LotResolution,
  Auction2LotState,
  Auction2Market,
  Auction2MatchCategory,
  Auction2MatchState,
  Auction2Penalty,
  Auction2Phase,
  Auction2Tournament,
} from './auction2.types.js';

/**
 * What a client may see. Two rules decide everything here:
 *
 *  1. A footballer's rating is hidden until he is SOLD. During bidding, and
 *     for a lot that went unsold (the card comes back later), the client gets
 *     the name and face only. (`openRatings` lifts this for one reader: see auction2.rating-viewers.)
 *  2. A client must never be able to tell a bot seat from a human one:
 *     `isBot` and `botProfile` never leave the server.
 */

export interface PublicAuction2Footballer {
  id: string;
  name: string;
  positionGroup: PositionGroup;
  imageUrl: string | null;
  currentClub: string | null;
  nationality: string | null;
  league: string | null;
  /** Which version of the player the card is: at his peak, or as he is today. Null for legacy categories. */
  version: 'prime' | 'today' | null;
  /** Present only once the player is sold. */
  rating?: number;
  /** Squad slot filled for free because the category ran out of players. */
  academy?: boolean;
  /** The exact position he is known for, and others he also plays. Null/empty: at home anywhere in his line. */
  position: Auction2Position | null;
  altPositions: Auction2Position[];
  /** What kind of player he is: known before he is sold, like his position. Absent: all-round. */
  playerType?: Auction2PlayerType;
  /** For a squad member: the slot of his line he stands in (left to right), and whether he plays there. */
  slotIndex?: number;
  slot?: Auction2Position;
  outOfPosition?: boolean;
  /** In a lineup the manager set himself: the rating points this slot costs the player. */
  penalty?: number;
}

export interface PublicAuction2Seat {
  canAddFriend?: true;
  seatId: string;
  userId: string | null;
  displayName: string;
  avatarUrl: string | null;
  ballId?: string;
  avatarCustomization: unknown | null;
  country?: string | null;
  favoriteClub?: string | null;
  tier: string | null;
  rp: number | null;
  card?: AuctionPlayer['card'];
  /** The celebrations it plays when it wins a player, scores or lifts the trophy (absent: none). */
  moments?: AuctionPlayer['moments'];
  budget: number;
  /** The most this seat can bid on one player right now (budget minus the reserve for its other empty slots). */
  maxBid: number;
  emptySlots: number;
  forfeited: boolean;
  /** Its manager left and a bot plays the seat on. Never says so of a seat that was a bot from the start. */
  botTakeover?: true;
  /** His connection is gone for now: his seat folds for him until he is back. */
  away?: true;
  /** He has left the league replay: his squad plays on, he is not watching. */
  left?: true;
  /** The manager this seat bought, and whether this match auctions managers at all. */
  manager: AuctionPlayer['manager'];
  managerNeeded: boolean;
  /** The shape this manager is buying for, and how many of each position it needs. */
  formation: FormationName;
  required: Record<PositionGroup, number>;
  /** Hidden until the league starts, so nobody can pick against a rival's choice. */
  tactic: AuctionTactic | null;
  tacticReady: boolean;
  squad: Record<PositionGroup, PublicAuction2Footballer[]>;
  /** What the seat paid per footballer id. */
  paid: Record<string, number>;
}

export interface PublicAuction2Lot {
  lotId: string;
  lotIndex: number;
  positionGroup: PositionGroup | 'MGR';
  /** Set on a manager lot: who he is and the style he brings. */
  manager: AuctionPlayer['manager'];
  footballer: PublicAuction2Footballer;
  eligibleSeatIds: string[];
  outSeatIds: string[];
  bids: { seatId: string; amount: number }[];
  highestBidderSeatId: string | null;
  highestBid: number;
  /** The lowest bid the lot accepts right now. */
  minBid: number;
  clockEndsAt: string | null;
  /** How long the clock now running was when it started. */
  clockMs?: number;
  /** Seats out of the lot because the price passed what they may bid (the rest of `outSeatIds` folded). */
  pricedOutSeatIds?: string[];
  resolution: Auction2LotResolution | null;
  winnerSeatId: string | null;
  winningBid: number;
  penalties: Auction2Penalty[];
  /** The silent auction: when the numbers can be written, and who has written one (never how much, until the lot settles: then `bids` holds them all). */
  silent?: { from: string; seatIds: string[] };
  /** The last deal: `seatId` chooses between a player everyone sees and a mystery player, who is named once he has chosen. */
  deal?: {
    seatId: string;
    named: { footballer: PublicAuction2Footballer; price: number };
    mystery: { footballer: PublicAuction2Footballer | null; price: number; clues: Auction2DealClue[] };
    pick: Auction2DealPick | null;
  };
}

export interface PublicAuction2Ranking {
  seatId: string;
  userId: string | null;
  displayName: string;
  rank: number;
  leaguePosition: number;
  points: number;
  teamOverall: number;
  budgetRemaining: number;
  forfeited: boolean;
}

export interface PublicAuction2MatchState {
  matchId: string;
  version: number;
  phase: Auction2Phase;
  formation: FormationName;
  required: Record<PositionGroup, number>;
  category: Auction2MatchCategory | null;
  /** Ranked: the packs on the table, whose turn it is to block one, and who blocked what. `category` is null until it is over. */
  packDraft?: PublicAuction2PackDraft;
  /** A table started from a friendly room: no points at stake, and "play again" means a new room, not the ranked queue. */
  friendly?: true;
  /** A friendly table: money left over pays for a signing in the January window. */
  transfers?: boolean;
  /** A friendly table: the managers are introduced until then. */
  introEndsAt?: string;
  rules: {
    minBid: number;
    bidStep: number;
    bidClockMs: number;
    /** The clock each accepted bid restarts once the lot has a bid. */
    raiseClockMs: number;
    /** The clock once only two managers are left in the lot. */
    duelClockMs: number;
  };
  seats: PublicAuction2Seat[];
  currentLot: PublicAuction2Lot | null;
  lotsPlayed: number;
  /** Players still to be signed across the table. */
  lotsRemaining: number;
  /** While `phase` is 'created': when the first lot opens. */
  firstLotAt: string | null;
  /** While `phase` is 'tactics': when the league starts regardless. */
  tacticsEndsAt: string | null;
  tournament: Auction2Tournament | null;
  tournamentStartedAt: string | null;
  /** The mid-league change window has closed: what the tournament holds now is final. */
  tournamentRevised: boolean;
  /** How many team talks have closed: after each one the matches still to come are new. */
  tournamentRevisions: number;
  /** `transferAfterMatchday`: the talk after this matchday is the January transfer window (`transferMs` long). */
  tournamentTimeline: Auction2Timeline & { transferAfterMatchday?: number };
  /** What the table can see of the pack: players left per line, and the next lots of the line being bought. */
  market?: Auction2Market;
  /** A friendly table: the seat that may set how fast the league plays. */
  hostSeatId?: string;
  /** The January transfer window, when this league has one. */
  transferWindow: PublicAuction2TransferWindow | null;
  rankings: PublicAuction2Ranking[] | null;
  createdAt: string;
  updatedAt: string;
}

export interface PublicAuction2PackDraft {
  packs: { slug: string; title: Record<string, string> }[];
  /** Seat ids in the order they block. */
  order: string[];
  bans: { seatId: string; slug: string }[];
  /** Whose turn it is; null once the pack is settled. */
  turnSeatId: string | null;
  turnStartsAt: string;
  turnEndsAt: string;
}

function publicPackDraft(state: Auction2MatchState): PublicAuction2PackDraft | null {
  const draft = state.packDraft;
  // Of interest until the auction begins.
  if (!draft || state.phase !== 'created') return null;
  return {
    packs: draft.packs.map(({ slug, title }) => ({ slug, title })),
    order: draft.order,
    bans: draft.bans,
    turnSeatId: packDraftSeat(state)?.seatId ?? null,
    turnStartsAt: draft.turnStartsAt,
    turnEndsAt: draft.turnEndsAt,
  };
}

/**
 * Everyone's spin is on show, like everyone's squad. What a manager picks stays his until the window closes (the
 * table is not even told who has decided: that would set the bots apart); the deals are public once made.
 */
export interface PublicAuction2TransferWindow {
  matchday: number;
  offers: Record<string, Auction2TransferOffer> | null;
  deals: Auction2TransferDeal[] | null;
}

function publicTransferWindow(state: Auction2MatchState): PublicAuction2TransferWindow | null {
  const window = state.transferWindow;
  if (!window) return null;
  return { matchday: window.matchday, offers: window.offers ?? null, deals: window.deals ?? null };
}

function isAcademy(footballer: AuctionFootballer): boolean {
  return footballer.id.startsWith('academy-');
}

export function toPublicAuction2Footballer(
  footballer: AuctionFootballer,
  options: { revealRating: boolean }
): PublicAuction2Footballer {
  return {
    id: footballer.id,
    name: footballer.name,
    positionGroup: footballer.positionGroup,
    imageUrl: footballer.imageUrl ?? null,
    currentClub: footballer.currentClub ?? null,
    nationality: footballer.nationality ?? null,
    league: footballer.league ?? null,
    version: footballer.version ?? null,
    position: footballer.position ?? null,
    altPositions: [...(footballer.altPositions ?? [])],
    ...(footballer.playerType && footballer.playerType !== 'all_round' ? { playerType: footballer.playerType } : {}),
    ...(options.revealRating && footballer.rating !== undefined ? { rating: footballer.rating } : {}),
    ...(isAcademy(footballer) ? { academy: true } : {}),
  };
}

function paidBySeat(state: Auction2MatchState): Map<string, Record<string, number>> {
  const paid = new Map<string, Record<string, number>>();
  const lots = state.currentLot ? [...state.completedLots, state.currentLot] : state.completedLots;
  for (const lot of lots) {
    if (!lot.winnerSeatId || lot.resolution === 'unsold' || lot.resolution === null) continue;
    const entry = paid.get(lot.winnerSeatId) ?? {};
    entry[lot.footballer.id] = lot.winningBid;
    paid.set(lot.winnerSeatId, entry);
  }
  // A January signing cost its fee: keyed by the id he plays under in the squad.
  for (const deal of state.transferWindow?.deals ?? []) {
    const entry = paid.get(deal.seatId) ?? {};
    entry[deal.in.id] = deal.fee;
    paid.set(deal.seatId, entry);
  }
  return paid;
}

/** A line of a squad, each player with the slot he stands in. The slots follow the manager's real formation. */
function publicLine(seat: AuctionPlayer, line: PositionGroup): PublicAuction2Footballer[] {
  const footballers = seat.team.slots[line];
  const placements = arrangeLine(footballers, slotsOf(seat.team.formation.name, line, seat.team.formation.required[line]));
  return footballers.map((footballer, at) => ({
    ...toPublicAuction2Footballer(footballer, { revealRating: true }),
    // A lineup the manager set himself is shown as he set it, with what each slot costs the player in it.
    ...(footballer.placed
      ? { slotIndex: footballer.placed.slotIndex, slot: footballer.placed.slot, outOfPosition: footballer.placed.penalty > 0, penalty: footballer.placed.penalty }
      : placements ? placements[at] : {}),
  }));
}

function toPublicSeat(
  seat: AuctionPlayer,
  paid: Record<string, number>,
  hideBotIds: boolean,
  showTactic: boolean,
  showFormation: boolean
): PublicAuction2Seat {
  // Before the first lot every seat reads as the default shape: a bot has chosen from the start, and that must not show.
  const formation = showFormation ? seat.team.formation : AUCTION2_FORMATION;
  return {
    seatId: seat.seatId,
    userId: hideBotIds && seat.isBot ? null : seat.userId ?? null,
    displayName: seat.displayName,
    avatarUrl: seat.avatarUrl ?? null,
    avatarCustomization: seat.avatarCustomization ?? null,
    ballId: seat.ballId,
    country: seat.country ?? null,
    favoriteClub: seat.favoriteClub ?? null,
    tier: seat.tier ?? null,
    rp: seat.rp ?? null,
    ...(seat.card ? { card: seat.card } : {}),
    ...(seat.moments ? { moments: seat.moments } : {}),
    budget: seat.budget,
    maxBid: maxBidFor(seat),
    emptySlots: getEmptySlots(seat.team),
    forfeited: Boolean(seat.forfeited),
    ...(seat.botTakeover ? { botTakeover: true as const } : {}),
    ...(seat.awaySince && !seat.forfeited ? { away: true as const } : {}),
    ...(seat.leftReplay ? { left: true as const } : {}),
    manager: seat.manager ?? null,
    managerNeeded: Boolean(seat.needsManager),
    formation: formation.name,
    required: { ...formation.required },
    tactic: showTactic ? seat.tactic ?? 'balanced' : null,
    // A bot is 'ready' from the start; showing that would mark it out, so readiness is only told once it no longer matters.
    tacticReady: showTactic,
    squad: {
      GK: publicLine(seat, 'GK'),
      DEF: publicLine(seat, 'DEF'),
      MID: publicLine(seat, 'MID'),
      FWD: publicLine(seat, 'FWD'),
    },
    paid,
  };
}

function toPublicLot(lot: Auction2LotState, openRatings: boolean): PublicAuction2Lot {
  const sold = lot.resolution === 'sold' || lot.resolution === 'assigned';
  return {
    lotId: lot.lotId,
    lotIndex: lot.lotIndex,
    positionGroup: lot.positionGroup,
    manager: lot.manager ?? null,
    footballer: toPublicAuction2Footballer(lot.footballer, { revealRating: sold || openRatings }),
    eligibleSeatIds: [...lot.eligibleSeatIds],
    outSeatIds: [...lot.outSeatIds],
    bids: lot.bids.map((bid) => ({ seatId: bid.seatId, amount: bid.amount })),
    highestBidderSeatId: lot.highestBidderSeatId,
    highestBid: lot.highestBid,
    minBid: minBidFor(lot),
    clockEndsAt: lot.clockEndsAt,
    ...(lot.clockMs ? { clockMs: lot.clockMs } : {}),
    ...(lot.pricedOutSeatIds?.length ? { pricedOutSeatIds: [...lot.pricedOutSeatIds] } : {}),
    ...(lot.silentFrom ? { silent: { from: lot.silentFrom, seatIds: Object.keys(lot.sealed ?? {}) } } : {}),
    ...(lot.deal ? {
      deal: {
        seatId: lot.deal.seatId,
        named: { footballer: toPublicAuction2Footballer(lot.deal.named.footballer, { revealRating: sold || openRatings }), price: lot.deal.named.price },
        mystery: {
          // Nobody is told who he is while the choice is open, nor an account that sees ratings early.
          footballer: sold ? toPublicAuction2Footballer(lot.deal.mystery.footballer, { revealRating: true }) : null,
          price: lot.deal.mystery.price,
          clues: lot.deal.mystery.clues.map((clue) => ({ ...clue })),
        },
        pick: lot.deal.pick ?? null,
      },
    } : {}),
    resolution: lot.resolution,
    winnerSeatId: lot.winnerSeatId,
    winningBid: lot.winningBid,
    penalties: lot.penalties.map((penalty) => ({ ...penalty })),
  };
}

/**
 * While the team talk is still to come, the rest of the league has only been
 * played provisionally: it is replayed with the new tactics when the talk
 * closes. Until then nobody is shown a result past the talk, or a manager could
 * read his future from the wire before choosing. The fixtures stay in place,
 * scoreless, so the client's timetable does not move.
 */
function publicTournament(state: Auction2MatchState): Auction2Tournament | null {
  if (!state.tournament) return null;
  // What a first half was played from stays on the server.
  const unsealed = ({ seed: _seed, ...tie }: Auction2Fixture): Auction2Fixture => tie;
  const tournament = { ...state.tournament, ...(state.tournament.semis ? { semis: state.tournament.semis.map(unsealed) } : {}), final: unsealed(state.tournament.final) };
  if (state.phase !== 'tournament' || state.tournamentRevised) return tournament;
  const half = nextHalfTime(state);
  // Every talk that has closed has let one more matchday be seen.
  const cut = auction2TimelineOf(state).changeAfterMatchday + (state.tournamentRevisions ?? 0);
  // The whole league has been shown and only the talk before the final is open: the table is final and so is who plays it.
  const leagueOver = !tournament.league.some((fixture) => fixture.matchday > cut);
  const blank = (fixture: Auction2Fixture): Auction2Fixture => ({
    fixtureId: fixture.fixtureId, stage: fixture.stage, matchday: fixture.matchday,
    homeSeatId: fixture.homeSeatId, awaySeatId: fixture.awaySeatId,
    homeGoals: 0, awayGoals: 0, goals: [], penalties: null, winnerSeatId: null, events: [],
  });
  // Up to the break of the knockout being played: the second half is only a forecast until the managers have chosen in it.
  const firstHalf = (tie: Auction2Fixture): Auction2Fixture => ({
    ...blank(tie),
    homeGoals: tie.atBreak?.home ?? 0, awayGoals: tie.atBreak?.away ?? 0,
    goals: tie.goals.filter((goal) => goal.minute <= 45), events: (tie.events ?? []).filter((event) => event.minute <= 45),
    addedTime: [tie.addedTime?.[0] ?? 0, 0], firstHalfOnly: true,
    ...(tie.atBreak ? { atBreak: tie.atBreak } : {}), ...(tie.tactics ? { tactics: tie.tactics } : {}), ...(tie.odds ? { odds: tie.odds } : {}), ...(tie.inForm ? { inForm: tie.inForm } : {}),
  });
  return {
    // The provisional seed stays here as well. It could not give the future away in any case: the rest of the
    // league is replayed on a new, private seed when the talk closes.
    seed: '',
    teams: tournament.teams,
    ...(tournament.titleChances ? { titleChances: tournament.titleChances } : {}),
    league: tournament.league.map((fixture) => (fixture.matchday > cut ? blank(fixture) : fixture)),
    // The rows stay (the client builds its table on them), in seat order and empty: the final standings are a result too.
    table: leagueOver ? tournament.table : state.seats.map((seat, index) => ({
      seatId: seat.seatId, played: 0, won: 0, drawn: 0, lost: 0, goalsFor: 0, goalsAgainst: 0, points: 0, position: index + 1,
    })),
    // Who reaches the semi-finals is a result too, until the league is over; who wins them, until they are played.
    ...(tournament.semis ? { semis: tournament.semis.map((tie) => (half === 'final' ? tie : half === 'semi' ? firstHalf(tie) : leagueOver ? blank(tie) : { ...blank(tie), homeSeatId: '', awaySeatId: '' })) } : {}),
    // Who reaches the final is a result too, until the league is over (and, with semi-finals, until they are played).
    final: half === 'final' ? firstHalf(tournament.final) : leagueOver && !tournament.semis ? blank(tournament.final) : { ...blank(tournament.final), homeSeatId: '', awaySeatId: '' },
    championSeatId: '',
  };
}

export function toPublicAuction2MatchState(state: Auction2MatchState, options: { openRatings?: boolean } = {}): PublicAuction2MatchState {
  // Guest practice tables: bots are anonymous, so their roster user ids stay server-side too.
  const hideBotIds = state.origin === 'practice';
  const paid = paidBySeat(state);
  const packDraft = publicPackDraft(state);
  const required = state.seats[0]?.team.formation.required ?? { GK: 0, DEF: 0, MID: 0, FWD: 0 };
  return {
    matchId: state.matchId,
    version: state.version,
    phase: state.phase,
    formation: state.formation,
    required: { ...required },
    category: packDraftOpen(state) ? null : state.category ?? null,
    ...(packDraft ? { packDraft } : {}),
    ...(state.origin === 'lobby' ? { friendly: true as const, transfers: plannedTransferMatchday(state) !== null } : {}),
    ...(state.introEndsAt && state.phase === 'created' ? { introEndsAt: state.introEndsAt } : {}),
    rules: {
      minBid: AUCTION2_MIN_PLAYER_COST,
      bidStep: AUCTION2_BID_STEP,
      bidClockMs: state.bidClockMs ?? AUCTION2_BID_CLOCK_MS,
      raiseClockMs: state.raiseClockMs ?? state.bidClockMs ?? AUCTION2_BID_CLOCK_MS,
      duelClockMs: state.duelClockMs ?? state.raiseClockMs ?? state.bidClockMs ?? AUCTION2_BID_CLOCK_MS,
    },
    seats: state.seats.map((seat) => ({
      ...toPublicSeat(seat, paid.get(seat.seatId) ?? {}, hideBotIds, state.phase === 'tournament' || state.phase === 'finished', state.phase !== 'created'),
      ...auctionFriendAction(state, seat, true),
    })),
    currentLot: state.currentLot ? toPublicLot(state.currentLot, options.openRatings === true) : null,
    lotsPlayed: state.completedLots.length + (state.currentLot ? 1 : 0),
    // Everything still to be signed, the managers included.
    lotsRemaining: state.seats
      .filter((seat) => !isVacant(seat))
      .reduce((sum, seat) => sum + emptySlotsOf(seat), 0),
    firstLotAt: state.firstLotAt ?? null,
    tacticsEndsAt: state.phase === 'tactics' ? state.tacticsEndsAt ?? null : null,
    tournament: publicTournament(state),
    tournamentStartedAt: state.tournamentStartedAt ?? null,
    tournamentRevised: Boolean(state.tournamentRevised),
    tournamentRevisions: state.tournamentRevisions ?? 0,
    tournamentTimeline: state.transferWindow
      ? { ...auction2TimelineOf(state), transferAfterMatchday: state.transferWindow.matchday }
      : auction2TimelineOf(state),
    // The pack is only of interest while it is being bought.
    ...(state.market && (state.phase === 'bidding' || state.phase === 'lot_result') ? { market: state.market } : {}),
    ...(hostSeatOf(state) ? { hostSeatId: hostSeatOf(state)!.seatId } : {}),
    transferWindow: publicTransferWindow(state),
    rankings: state.rankings
      ? state.rankings.map(({ isBot, userId, ...rest }) => ({
          ...rest,
          userId: hideBotIds && isBot ? null : userId ?? null,
        }))
      : null,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
  };
}

export function findAuction2SeatByUserId(state: Auction2MatchState, userId: string): AuctionPlayer | null {
  return state.seats.find((seat) => !seat.isBot && seat.userId === userId) ?? null;
}
