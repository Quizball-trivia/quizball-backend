import { createHash } from 'node:crypto';
import { isComputerRun, isVacant } from './auction2.rules.js';
import { POSITION_GROUPS } from '../auction.constants.js';
import type { AuctionFootballer, AuctionPlayer, PositionGroup } from '../auction.types.js';
import type { ClubSeason, DraftPlayer, Pos, Role } from '../../draft/draft.rules.js';
import { AUCTION2_MIN_PLAYER_COST, auction2ChangeWindowMs, auction2FormatOf, auction2TimelineOf, auction2TransferMatchday } from './auction2.constants.js';
import { isAuction2Position, positionInLine, slotPenalty, type Auction2Position } from './auction2.positions.js';
import type { Auction2MatchState } from './auction2.types.js';

/**
 * The January transfer window (owner 2026-12-20). Between the two rounds of a home-and-away league each manager
 * spins a real club and season (Football Draft's squads and season ratings, the same scale as an Auction rating),
 * sees its players with a price, and may sign ONE of them in place of one of his own, paid from the money he
 * kept back in the auction. Pure: the service deals the spins (it holds the Draft pack) and closes the window.
 *
 * The man who makes way just leaves the squad: no fee comes back, so the window rewards money kept, not money spent.
 */

const MILLION = 1_000_000;
/** The most players a spun squad shows: its best, so the list fits a phone. */
export const TRANSFER_OFFER_SIZE = 18;
/** A bot signs only for at least this many rating points over the man he drops. */
const BOT_MIN_GAIN = 3;

/**
 * The fee for a player of this rating, in euros. Fitted to what Auction 2.0 tables actually paid when a lot was
 * contested (3,371 sales above the €3M minimum on staging, December 2026): median about €10M at 70, €16M at 80,
 * €20M at 85, €40M at 90 and €69M at 97. Two exponential pieces meet at €20M for an 85: +4.6% a point below it,
 * +11% a point above it. Whole millions, never below the auction's own minimum price.
 */
export function transferFee(rating: number): number {
  const k = rating <= 85 ? 0.045 : 0.105;
  const millions = Math.round(20 * Math.exp(k * (rating - 85)));
  return Math.max(AUCTION2_MIN_PLAYER_COST, millions * MILLION);
}

/** A Draft role as an Auction position (a second striker and a centre-forward are both strikers). */
const ROLE_POSITION: Record<Role, Auction2Position> = {
  GK: 'GK', CB: 'CB', LB: 'LB', RB: 'RB', DM: 'CDM', CM: 'CM', AM: 'CAM', LM: 'LM', RM: 'RM', LW: 'LW', RW: 'RW', SS: 'ST', CF: 'ST',
};

export interface Auction2TransferPlayer {
  id: string;
  name: string;
  /** The line he plays, then the others he covers. */
  lines: PositionGroup[];
  position: Auction2Position | null;
  rating: number;
  fee: number;
  apps: number;
  goals: number;
}

export interface Auction2TransferOffer {
  clubId: string;
  club: string;
  /** "2004/05". */
  season: string;
  leagueId: string;
  players: Auction2TransferPlayer[];
}

export interface Auction2TransferChoice {
  /** The offered player he signs. */
  inId: string;
  /** His own footballer who makes way. */
  outId: string;
}

export interface Auction2TransferDeal {
  seatId: string;
  club: string;
  season: string;
  in: { id: string; name: string; rating: number };
  out: { id: string; name: string; rating: number | null };
  fee: number;
}

export interface Auction2TransferWindow {
  /** The matchday whose team talk is the window. */
  matchday: number;
  /** Each manager's spin, dealt by the server once the first round is under way. Absent: not dealt yet. */
  offers?: Record<string, Auction2TransferOffer>;
  /** What each manager has picked so far; null = he chose to sign nobody. Read when the window closes. */
  choices?: Record<string, Auction2TransferChoice | null>;
  /** The window has closed: the signings made, in seat order. */
  deals?: Auction2TransferDeal[];
}

const LINE_OF: Record<Pos, PositionGroup> = { GK: 'GK', DEF: 'DEF', MID: 'MID', FWD: 'FWD' };

/** The matchday whose talk will be this table's window, or null: a league with no halfway point, or a table that plays without one. */
export function plannedTransferMatchday(state: Pick<Auction2MatchState, 'origin' | 'seats' | 'format' | 'transfers'>): number | null {
  // Friendly rooms only (owner 2026-12-21), and there only when the host turns it on (owner 2027-01-02). A friendly
  // match made before that has no answer of its own: it was started with a window.
  if (state.origin !== 'lobby' || state.transfers === false) return null;
  return auction2TransferMatchday(state.seats.length, auction2FormatOf(state.seats.length, state.format).rounds);
}

/** The window of a match that has started its league, when it has one coming (plannedTransferMatchday). */
export function openTransferWindow(state: Auction2MatchState): Auction2MatchState {
  if (state.transferWindow || state.phase !== 'tournament') return state;
  const matchday = plannedTransferMatchday(state);
  return matchday === null ? state : { ...state, transferWindow: { matchday } };
}

/** The matchday whose talk is the window, for the timetable; null when the match has none. */
export const transferMatchdayOf = (state: Pick<Auction2MatchState, 'transferWindow'>): number | null => state.transferWindow?.matchday ?? null;

/** Is the window open right now? Read off the same timetable the screens play. */
export function transferWindowOpen(state: Auction2MatchState, nowMs: number): boolean {
  const window = state.transferWindow;
  if (!window || window.deals || !state.tournamentStartedAt || !state.tournament) return false;
  // The window is the talk after its matchday: it is open only while that talk is the next one to close.
  const closed = state.tournamentRevisions ?? 0;
  if (closed !== window.matchday - 1) return false;
  const { opensMs, closesMs } = auction2ChangeWindowMs(window.matchday, window.matchday, auction2TimelineOf(state));
  const started = Date.parse(state.tournamentStartedAt);
  return nowMs >= started + opensMs && nowMs < started + closesMs;
}

const seededUnit = (seed: string): number => parseInt(createHash('sha256').update(seed).digest('hex').slice(0, 8), 16) / 0x100000000;
const normName = (name: string) => name.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Every footballer in the match, by name: a man already at the table is never on offer. */
function namesAtTable(state: Auction2MatchState): Set<string> {
  return new Set(state.seats.flatMap((seat) => POSITION_GROUPS.flatMap((line) => seat.team.slots[line].map((footballer) => normName(footballer.name)))));
}

/** The real person behind a Draft player (one person, many club-seasons). */
const personOf = (player: DraftPlayer) => player.personId ?? player.id;

/**
 * `taken`: names at the table; `offered`: people already on another manager's list. Nobody is on two lists, and no
 * one already at the table is offered again under any of his club-seasons.
 */
function offerOf(club: ClubSeason, taken: ReadonlySet<string>, offered: Set<string>): Auction2TransferOffer {
  const players = club.players
    .filter((player) => Number.isFinite(player.rating) && !taken.has(normName(player.name)) && !offered.has(personOf(player)) && !offered.has(`name:${normName(player.name)}`))
    .sort((a, b) => b.rating - a.rating || a.name.localeCompare(b.name))
    .slice(0, TRANSFER_OFFER_SIZE)
    .map((player: DraftPlayer): Auction2TransferPlayer => {
      const line = LINE_OF[player.pos];
      const position = player.role ? ROLE_POSITION[player.role] : null;
      return {
        id: player.id,
        name: player.name,
        lines: [line, ...(player.alt ?? []).map((pos) => LINE_OF[pos]).filter((other) => other !== line)],
        position: position && positionInLine(position, line) ? position : null,
        rating: Math.round(player.rating),
        fee: transferFee(Math.round(player.rating)),
        apps: player.apps,
        goals: player.goals,
      };
    });
  for (const id of players.map((player) => player.id)) {
    const player = club.players.find((entry) => entry.id === id)!;
    offered.add(personOf(player));
    offered.add(`name:${normName(player.name)}`);
  }
  return { clubId: club.clubId, club: club.club, season: club.season, leagueId: club.leagueId, players };
}

/** What the window needs from Football Draft's pack: a seeded spin of one club and season. */
export interface TransferMarket {
  leagues: readonly { id: string }[];
  spin: (leagueId: string, era: 'all', seed: string, used: readonly string[]) => ClubSeason;
}

/**
 * Deals every manager still at the table his spin: a league, then a club and season in it, each from a seed only
 * the server knows. Two managers never spin the same club and season. Dealt once; a later call changes nothing.
 */
export function dealTransferOffers(state: Auction2MatchState, market: TransferMarket, seed: string): Auction2MatchState {
  const window = state.transferWindow;
  if (!window || window.offers || window.deals || market.leagues.length === 0) return state;
  const taken = namesAtTable(state);
  // The Draft's spin skips the clubs in `used` (by club, every season of it), as the Draft itself does.
  const used: string[] = [];
  const offered = new Set<string>();
  const offers: Record<string, Auction2TransferOffer> = {};
  for (const seat of state.seats) {
    if (isVacant(seat)) continue;
    const league = market.leagues[Math.floor(seededUnit(`${seed}|league|${seat.seatId}`) * market.leagues.length)];
    const club = market.spin(league.id, 'all', `${seed}|club|${seat.seatId}`, used);
    used.push(club.clubId);
    offers[seat.seatId] = offerOf(club, taken, offered);
  }
  return { ...state, transferWindow: { ...window, offers } };
}

export class Auction2TransferError extends Error {}

/** Where a footballer of this seat stands: his line and place in it. */
function findOwn(seat: AuctionPlayer, footballerId: string): { line: PositionGroup; index: number; footballer: AuctionFootballer } | null {
  for (const line of POSITION_GROUPS) {
    const index = seat.team.slots[line].findIndex((footballer) => footballer.id === footballerId);
    if (index >= 0) return { line, index, footballer: seat.team.slots[line][index] };
  }
  return null;
}

/** Checks a choice against the seat's spin, squad and money; throws a plain reason when it does not stand. */
function checkChoice(seat: AuctionPlayer, offer: Auction2TransferOffer | undefined, choice: Auction2TransferChoice) {
  const incoming = offer?.players.find((player) => player.id === choice.inId);
  if (!incoming) throw new Auction2TransferError('That player is not on your list');
  const own = findOwn(seat, choice.outId);
  if (!own) throw new Auction2TransferError('That player is not in your squad');
  if (!incoming.lines.includes(own.line)) throw new Auction2TransferError('He does not play that position');
  if (incoming.fee > seat.budget) throw new Auction2TransferError('Not enough money for this transfer');
  return { incoming, own };
}

/**
 * A manager's pick while the window is open: one signing (`choice`), or none (`null`). He may change it until the
 * window closes; the money moves only then.
 */
export function chooseTransfer(state: Auction2MatchState, seatId: string, choice: Auction2TransferChoice | null, nowMs: number): Auction2MatchState {
  const window = state.transferWindow;
  if (!window || !transferWindowOpen(state, nowMs)) throw new Auction2TransferError('The transfer window is closed');
  const seat = state.seats.find((entry) => entry.seatId === seatId);
  if (!seat || seat.forfeited) throw new Auction2TransferError('Seat is not in this auction');
  if (choice) checkChoice(seat, window.offers?.[seatId], choice);
  return { ...state, transferWindow: { ...window, choices: { ...window.choices, [seatId]: choice } } };
}

/** A bot's pick: the biggest upgrade it can pay for, over the weakest man of a line the new one plays. */
export function botTransferChoice(seat: AuctionPlayer, offer: Auction2TransferOffer | undefined): Auction2TransferChoice | null {
  if (!offer) return null;
  let best: { choice: Auction2TransferChoice; gain: number } | null = null;
  for (const incoming of offer.players) {
    if (incoming.fee > seat.budget) continue;
    for (const line of incoming.lines) {
      for (const footballer of seat.team.slots[line]) {
        const gain = incoming.rating - (footballer.rating ?? 0);
        if (gain >= BOT_MIN_GAIN && (!best || gain > best.gain)) best = { choice: { inId: incoming.id, outId: footballer.id }, gain };
      }
    }
  }
  return best?.choice ?? null;
}

/** The new man, in the place of the one who makes way: the same line and slot, marked with what that slot costs him. */
function signed(incoming: Auction2TransferPlayer, line: PositionGroup, replaced: AuctionFootballer, club: string): AuctionFootballer {
  const positions = { position: incoming.position && positionInLine(incoming.position, line) ? incoming.position : null };
  const footballer: AuctionFootballer = {
    id: `transfer:${incoming.id}`,
    name: incoming.name,
    positionGroup: line,
    rating: incoming.rating,
    trueValue: incoming.fee,
    startingPrice: incoming.fee,
    currentClub: club,
    imageUrl: null,
    ...positions,
  };
  // A lineup the manager set by hand keeps its slot; the newcomer pays what that slot costs him there.
  if (replaced.placed && isAuction2Position(replaced.placed.slot)) {
    return { ...footballer, placed: { ...replaced.placed, penalty: slotPenalty(footballer, replaced.placed.slot, line) } };
  }
  return footballer;
}

/**
 * The window closes: every pick that still stands is made (a bot picks now), the fee leaves the buyer's money, the
 * man who made way leaves the squad. A pick that no longer stands (he spent the money elsewhere, which cannot
 * happen in the league, or a forged one) is dropped. Run BEFORE the rest of the league is played again.
 */
export function closeTransferWindow(state: Auction2MatchState): Auction2MatchState {
  const window = state.transferWindow;
  if (!window || window.deals) return state;
  const deals: Auction2TransferDeal[] = [];
  const seats = state.seats.map((seat): AuctionPlayer => {
    if (isVacant(seat)) return seat;
    const offer = window.offers?.[seat.seatId];
    const choice = isComputerRun(seat) ? botTransferChoice(seat, offer) : window.choices?.[seat.seatId] ?? null;
    if (!choice) return seat;
    let checked: ReturnType<typeof checkChoice>;
    try {
      checked = checkChoice(seat, offer, choice);
    } catch {
      return seat;
    }
    const { incoming, own } = checked;
    const line = [...seat.team.slots[own.line]];
    line[own.index] = signed(incoming, own.line, own.footballer, offer!.club);
    deals.push({
      seatId: seat.seatId,
      club: offer!.club,
      season: offer!.season,
      in: { id: `transfer:${incoming.id}`, name: incoming.name, rating: incoming.rating },
      out: { id: own.footballer.id, name: own.footballer.name, rating: own.footballer.rating ?? null },
      fee: incoming.fee,
    });
    // A saved lineup names the man who made way: the newcomer takes his place in it too.
    const lineup = seat.lineup
      ? { ...seat.lineup, order: seat.lineup.order.map((id) => (id === own.footballer.id ? `transfer:${incoming.id}` : id)) }
      : seat.lineup;
    return {
      ...seat,
      budget: seat.budget - incoming.fee,
      ...(lineup ? { lineup } : {}),
      team: { ...seat.team, slots: { ...seat.team.slots, [own.line]: line } },
    };
  });
  return { ...state, seats, transferWindow: { ...window, deals } };
}
