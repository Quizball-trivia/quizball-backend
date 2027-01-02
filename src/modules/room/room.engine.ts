import type { SeatItemAnswer } from './room.item-crowd.js';
import type { TransactionSql } from '../../db/index.js';
import type { GapSeen } from '../content-gaps/content-gaps.buffer.js';
import type { z } from 'zod';
import type { RoomPoolItem } from './room.repo.js';
import type { RoomGameId, RoomLocale } from './room.types.js';

export type RoomSeatStatus = 'in' | 'away' | 'withdrawn';
export type RoomSeatChange = { seat: number; change: 'away' | 'back' | 'leave' };

/** What the runtime reads from any game's state: its next deadline (ms epoch) and each seat's presence. */
export interface RoomEngineState {
  deadline: number;
  status: RoomSeatStatus[];
}

export interface RoomEngineStanding { seat: number; points: number; roundWins: number; place: number }

/** What a match may freeze when the gate closes: the admitted seats' languages and the Russian names switched on then. */
export interface RoomStartContext {
  locales: readonly RoomLocale[];
  russianVersion: string | null;
  /** The Greek names switched on when the gate closed (absent: none). */
  greekVersion?: string | null;
  arabicVersion?: string | null;
  /** The room host's seat when the gate admitted them (games with a host-only control, e.g. a kick-off); null otherwise. */
  hostSeat?: number | null;
  /** Which admitted seats are computer players (an online table's bot seat); absent or all false otherwise. */
  bots?: readonly boolean[];
  /** Each computer seat's strength as pinned when the table formed (null: the game's default). */
  botSkill?: ReadonlyArray<number | null>;
  /** Each computer seat's personality seed (its roster profile's), for a game whose bots have habits; null: none. */
  botSeed?: ReadonlyArray<number | null>;
}

/**
 * A room game's rules, pure: no I/O, time comes in as `nowMs` (the database clock read under the match lock). The
 * runtime owns the ready gate, presence and absence windows, idempotency, the phase token and the lifecycle; the
 * engine owns the game. `tick`, `afterOutage` and `seatsChanged` return the state they were given when nothing changes.
 */
/** Items per difficulty from the game's pool, of one tag when given. */
/**
 * `history: false`: skip the players' recent matches (a game that takes the whole pool, where that order changes nothing).
 * `audience`: only items for everyone (`aud:all`, or no `aud:` tag) or for every one of these audience tags.
 */
/** `categories`: only items of these categories (payload.category.id), the counts then per category and difficulty. */
/**
 * `source: 'questions'`: the published multiple-choice bank instead of the game's own pool (a game with both, such as
 * Football Treble: its roster from the pool, its questions from the bank). See poolOf.
 */
export type RoomPoolPick = (wanted: Record<string, number>, tag?: string, opts?: { history?: boolean; audience?: string[] | null; categories?: string[] | null; source?: 'pool' | 'questions'; /** The market everybody in the match is from: only then what just that market sees may be among them (Kick Off's categories). */ market?: string | null }) => Promise<RoomPoolItem[]>;

/** Who the match is for, as known when it is dealt: the human seats' interface languages (those that sent one). */
export interface RoomDealContext {
  locales: string[];
  /** Some human seat sent no language (an older client): content must suit everyone. */
  unknownLocale: boolean;
  /** Who sits where (seat order): a game may deal per seat (the zone match draft shows each seat's record). */
  players?: Array<{ userId: string; isGuest: boolean; isBot: boolean; /** A roster computer player's strength (0..1); absent for a per-match one. */ skill?: number }>;
  /**
   * The newest engine version every human seat's screen can draw, when the starter checked (a game whose newer version
   * is a choice, such as the zone match draft, deals that version only within it). Absent: not checked.
   */
  maxVersion?: number;
  /** 'queue': a matchmaking queue started it. */
  origin?: 'queue' | null;
  /** A ranked table: content must suit every person at it (a game never relaxes its audience rule for one). */
  ranked?: boolean;
  /** How often people answer these bank questions right, where the bank has enough answers (a table with computer seats). */
  accuracy?(itemIds: readonly string[]): Promise<Record<string, number>>;
}

export interface RoomEngine<Content, State extends RoomEngineState, Command, Options = null> {
  game: RoomGameId;
  version: number;
  commandSchema: z.ZodType<Command>;
  /** Validates a stored pack; null when it is not this engine's content. */
  parseContent(raw: unknown): Content | null;
  /** The same answer, letting other players' work run in between: for a pack that takes long. */
  parseContentInSlices?(raw: unknown): Promise<Content | null>;
  /** Validates a room's options (what the host chose: which clubs, how hard); undefined when they are not this game's. */
  parseOptions(raw: unknown): Options | undefined;
  /**
   * The version a new match of these options is stored under (default `version`): content an older build cannot read
   * gets a version that build does not know, so its replicas leave the match to the ones that can run it.
   */
  versionFor?(options: Options): number;
  /** The version a freshly dealt pack runs under, when the pack itself decides (it wins over `versionFor`). */
  versionForContent?(content: Content): number;
  /**
   * Picks a match's content from the private pool; null when the pool cannot fill a pack. `seats`: the room's members
   * at creation (the ready gate may admit fewer).
   */
  deal(pick: RoomPoolPick, options: Options, seats: number, ctx?: RoomDealContext): Promise<{ itemIds: string[]; content: unknown } | null>;
  /**
   * Attaches what the rules need besides the stored pack (the footballers of its release). In memory only; called on
   * every load, so it must be cheap once warm. Throws when it cannot: the match then waits for the next attempt. `state` is
   * the stored state when there is one (what the match froze at its start, e.g. Russian names). `tx`: the transaction
   * holding the match lock, for a cold read (a second connection under the lock could wait on a full pool); under it, what
   * is only in memory and missing is a retryable `room_content_unavailable` (the next call hydrates before the lock).
   */
  hydrate?(content: Content, state: State | null, tx?: TransactionSql): Promise<Content>;
  start(seats: number, content: Content, nowMs: number, context?: RoomStartContext): State;
  /** Moves the game's own clock up to `nowMs`, one boundary per call. */
  tick(state: State, content: Content, nowMs: number): State;
  /** The server was not running when a deadline passed: an open phase gets a fresh window, nobody is charged. */
  afterOutage(state: State, content: Content, nowMs: number): State;
  /** `nowMs`: when the changes happened (an absence deadline settled in order, or the database clock for a live change). */
  seatsChanged(state: State, changes: readonly RoomSeatChange[], nowMs: number): State;
  apply(state: State, content: Content, seat: number, command: Command, nowMs: number, arrivedMs?: number): { state: State; error?: string };
  /**
   * Whether a command is judged by when it reached the server, not by when it got to it, so a wait for the match or the
   * database is not the player's. The clock is then settled only up to `arrivedMs` before `apply` (which gets it too), and
   * to the present after it. `state`: as stored. Absent: never.
   */
  judgedByArrival?(state: State, command: Command, arrivedMs: number): boolean;
  /** Whether the phase now running takes such commands: while one waits to be handled, neither the timer nor a late command closes it. */
  openToAnswers?(state: State): boolean;
  /** What the other player's screen may hear of a command just applied, ahead of the state (see room-signals). Absent or null: only that it was made. */
  told?(state: State, seat: number, command: Command): { right: boolean; ms: number } | null;
  terminal(state: State): 'completed' | 'cancelled' | null;
  standings(state: State): RoomEngineStanding[];
  /**
   * Per seat: it left while the match was still to be decided (a forfeit when the match is rated). A seat that left
   * after the result was settled is not one. Absent: a seat marked withdrawn at the end counts as having forfeited.
   */
  forfeited?(state: State): boolean[];
  /** An online table that completed: whether its places are paid (false: it ended without being played out). Absent: paid. */
  rewarded?(state: State): boolean;
  /** Seats the game itself took out while it goes on (missed turns): at a queue match their places are given up at once. */
  takenOut?(state: State): boolean[];
  /**
   * Per seat, how much it really played, for a rated match's coins: the turns (or questions) it had and attempted
   * (`total` null when the game cannot say how many it had), and whether it got at least one right.
   */
  participation?(state: State): Array<{ attempted: number; total: number | null; scored: boolean }>;
  /**
   * How much of the match was played, in the game's own unit (rounds revealed, legs, turns): a rated result pays only
   * from the shortest possible decided match on. Absent: the game has no natural unit and the general play time applies.
   */
  unitsPlayed?(state: State): number;
  /**
   * The deadline a snapshot may show, when the stored one holds more than the game's own (a computer seat's planned
   * move): absent, the match's scheduler deadline is shown.
   */
  publicDeadline?(state: State): number;
  /** What `seat` sees. Never something the game has not revealed. */
  view(state: State, content: Content, seat: number, locale: RoomLocale): unknown;
  /**
   * For a "that was right" report: what a text refused in `round` was about. Null when the game would accept it
   * there, or the round's answers are not out yet (a report must never work as a way to test answers).
   */
  refusal?(state: State, content: Content, round: number, text: string): RoomRefusal | null;
  /** A slow game's own absence allowance (one disconnection, and all of a seat's in a match); the runtime's otherwise. */
  absence?: { awayMs: number; budgetMs: number };
  /**
   * Per seat and question category, what the seat answered (and got right) in a completed match; the runtime adds it to
   * the players' per-category stats once, when the match completes. Bots and guests are never counted.
   */
  categoryStats?(state: State): Array<{ seat: number; categoryId: string; answered: number; correct: number }>;
  /**
   * Per question of a completed match, each seat's own first answer (no helpline that changes the choice): the runtime
   * adds the humans' to how the crowd answers it (room.item-crowd), which computer players answer from.
   */
  itemAnswers?(state: State, content: Content): SeatItemAnswer[];
  /**
   * Season 3 badge evidence per seat for a completed match (feats, per-category questions faced); null when the match
   * cannot earn (not ended on the score, or its accounting is incomplete). The runtime records it once, at completion.
   */
  badgeFacts?(state: State): RoomSeatBadgeFacts[] | null;
  /**
   * Diagnostics only, never state: the content gaps a command `seat` just made revealed (`before` → `after` is the
   * applied command). The runtime records them after the command commits; a replayed command is never asked again.
   */
  gaps?(before: State, after: State, content: Content, seat: number, command: Command): GapSeen[];
  /** The same for a command the rules turned down with `error`: a game that keeps nothing of a name it does not know. */
  refusedGaps?(state: State, content: Content, command: Command, error: string): GapSeen[];
  /**
   * What each seat's card shows besides name and avatar (the zone match: recent form W/D/L newest first, favourite
   * club id). Read outside any lock and cached by the game, as snapshots are built often; it must never throw. A seat
   * whose card isn't read within `waitMs` is left out of the map (its snapshot goes without it).
   */
  seatCards?(matchId: string, seats: ReadonlyArray<{ user_id: string; is_ai?: boolean }>, waitMs?: number): Promise<Map<string, RoomSeatCard>>;
}

export interface RoomSeatBadgeFacts {
  seat: number;
  perfect: boolean;
  comeback: boolean;
  specialist: Array<{ categoryId: string; faced: number; correct: number }>;
  /** Tenable lists the seat found all ten answers of on its own, by list id (Perfect Ten counts a list once). */
  perfectTen?: string[];
}

export interface RoomSeatCard { form: Array<'W' | 'D' | 'L'>; clubId: string | null; country?: string | null }

export interface RoomRefusal { release: string; subject: string | null; resolvedPid: string | null }

export type AnyRoomEngine = RoomEngine<unknown, RoomEngineState, unknown, unknown>;
