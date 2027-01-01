/** Freecroco ranked plays (contract §7.1): one partner_ranked_entries row per reserved play, from the queue join that
 *  reserves it to the match result that settles it. The row is keyed by the player, so it survives requeues, and it
 *  is the settlement ledger (one settlement per match and player). The match is one of the old quiz (`matches`) or of
 *  Kick Off (`room_matches`); everything else about a play is the same. */

import { randomUUID } from 'node:crypto';
import { sql, type TransactionSql } from '../../../../db/index.js';
import { logger } from '../../../../core/logger.js';
import { opponentKind, partnerBegin, partnerSavepoint, recordPartnerEvent } from '../../partner-analytics.js';
import { asSql, type Db } from '../../partner-db.js';
import { PartnerError } from '../../partner-errors.js';
import type { PartnerPrincipal } from '../../partner-player-auth.js';
import { cancelPlay } from '../../partner-quota.service.js';
import { afterPartnerSettle, settlePartnerPlay, startPartnerPlay } from '../kit.js';
import {
  rankedMaxScore,
  rankedPartnerResult,
  type RankedSideResult,
  type RankedSideTally,
  type RankedTerminalCause,
} from './ranked-points.js';
import { FIRST_RANKED_POINTS_VERSION, rankedPointsVersion } from './ranked-points-store.js';
import { kickOffCause, kickOffTallies, type KickOffSeat } from './kick-off-result.js';
import type { ZoneMatchState } from '../../../room/games/zone-match/zone-match.engine.js';

/** What Freecroco's ranked game is played as: the old quiz, or Kick Off. */
export type PartnerRankedEngine = 'quiz' | 'kick_off';

export type PartnerRankedEntryState = 'searching' | 'playing' | 'settled' | 'cancelled';

/** How a partner match ended; `no_contest` is the zero-interaction void (both plays returned). */
export type PartnerRankedCause = RankedTerminalCause | { kind: 'no_contest' } | { kind: 'pre_match_abort' };

export interface PartnerRankedEntry {
  id: string;
  playId: string;
  userId: string;
  partnerPlayerId: string;
  state: PartnerRankedEntryState;
  lobbyId: string | null;
  /** The old quiz's match. */
  matchId: string | null;
  /** The Kick Off match. */
  roomMatchId: string | null;
  engine: PartnerRankedEngine;
  terminalCause: string | null;
  outcome: 'win' | 'loss' | 'draw' | null;
  score: number | null;
  refunded: boolean;
  createdAt: Date;
  settledAt: Date | null;
}

interface EntryRow {
  id: string;
  play_id: string;
  partner_slug: string;
  environment: string;
  user_id: string;
  partner_player_id: string;
  state: PartnerRankedEntryState;
  lobby_id: string | null;
  match_id: string | null;
  room_match_id: string | null;
  engine: PartnerRankedEngine;
  search_id: string | null;
  terminal_cause: string | null;
  leaver_user_id: string | null;
  /** The points table version in force when the match started; null only on entries attached before versions. */
  points_version: number | null;
  /** First time the player was shown an opponent (lobby state / match_found) on this play. */
  opponent_shown_at: Date | null;
  outcome: PartnerRankedEntry['outcome'];
  score: number | null;
  refunded: boolean;
  created_at: Date;
  settled_at: Date | null;
}

function toEntry(row: EntryRow): PartnerRankedEntry {
  return {
    id: row.id,
    playId: row.play_id,
    userId: row.user_id,
    partnerPlayerId: row.partner_player_id,
    state: row.state,
    lobbyId: row.lobby_id,
    matchId: row.match_id,
    roomMatchId: row.room_match_id,
    engine: row.engine,
    terminalCause: row.terminal_cause,
    outcome: row.outcome,
    score: row.score,
    refunded: row.refunded,
    createdAt: row.created_at,
    settledAt: row.settled_at,
  };
}

/** Which game this partner's next queue join plays. */
export async function partnerRankedEngine(partner: { slug: string; environment: string }, db: Db = sql): Promise<PartnerRankedEngine> {
  const [row] = await db<{ ranked_engine: PartnerRankedEngine }[]>`
    SELECT ranked_engine FROM partner_config_versions WHERE partner_slug = ${partner.slug} AND environment = ${partner.environment}`;
  return row?.ranked_engine ?? 'quiz';
}

/** The game a player's page opens: a search or draft of the old quiz is finished as that, whatever the partner plays since. */
export async function partnerRankedEngineFor(partner: { slug: string; environment: string }, open: Pick<PartnerRankedEntry, 'engine'> | null): Promise<PartnerRankedEngine> {
  return open?.engine === 'quiz' ? 'quiz' : partnerRankedEngine(partner);
}

/** The entries of one match. */
const onMatch = (tx: Db, engine: PartnerRankedEngine, matchId: string) =>
  (engine === 'kick_off' ? tx`room_match_id = ${matchId}` : tx`match_id = ${matchId}`);

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '23505';
}

export async function getOpenPartnerRankedEntry(userId: string, db: Db = sql): Promise<PartnerRankedEntry | null> {
  const [row] = await db<EntryRow[]>`
    SELECT * FROM partner_ranked_entries WHERE user_id = ${userId} AND state IN ('searching', 'playing')`;
  return row ? toEntry(row) : null;
}

/** The open entry of one play: null once it has ended, or when the play is not a ranked one. */
export async function getOpenPartnerRankedEntryForPlay(playId: string, db: Db = sql): Promise<PartnerRankedEntry | null> {
  const [row] = await db<EntryRow[]>`
    SELECT * FROM partner_ranked_entries WHERE play_id = ${playId} AND state IN ('searching', 'playing')`;
  return row ? toEntry(row) : null;
}

/**
 * The player's ranked play for a queue join: the open one if any (a re-sent join or a requeue never reserves
 * twice), else a newly reserved play (quota, Tbilisi day) created together with its entry. Throws PartnerError
 * (quota_exhausted, game_not_available, player_blocked, session_ended). `search`: the Kick Off search it is for; an open
 * play that still waits for a match moves to it, from whichever search or game held it before (both queues join under
 * the user's session lock, and neither while the other searches).
 */
export async function reservePartnerRankedPlay(
  partner: PartnerPrincipal,
  search: { engine: 'kick_off'; searchId: string } | { engine: 'quiz'; searchId?: undefined } = { engine: 'quiz' },
): Promise<{ entry: PartnerRankedEntry; reused: boolean }> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const open = await getOpenPartnerRankedEntry(partner.userId);
    if (open) {
      // Its match is on, or ended and about to be settled: only the settlement closes it (the other player's points hang on it too).
      if (open.state !== 'searching') return { entry: open, reused: true };
      const [play] = await sql<{ state: string }[]>`SELECT state FROM partner_plays WHERE id = ${open.playId}`;
      if (play?.state === 'started') {
        // A retry enqueues a fresh search on this play: its age, which the reconciler judges, restarts with it.
        await touchPartnerRankedSearch(partner.userId);
        const [held] = await sql<EntryRow[]>`
          UPDATE partner_ranked_entries SET engine = ${search.engine}, search_id = ${search.searchId ?? null}
          WHERE id = ${open.id} AND state = 'searching' RETURNING *`;
        // Returned meanwhile (its old search just ended): look again.
        if (!held) continue;
        return { entry: toEntry(held), reused: true };
      }
      // Its play ended elsewhere (a block cancels started plays): close the entry and reserve afresh.
      await sql`
        UPDATE partner_ranked_entries
        SET state = 'cancelled', terminal_cause = COALESCE(terminal_cause, 'blocked'),
            settled_at = clock_timestamp(), updated_at = clock_timestamp()
        WHERE id = ${open.id} AND state = 'searching'`;
    }
    const entryId = randomUUID();
    try {
      const { result } = await startPartnerPlay(partner, 'ranked', entryId, async (tx, play) => {
        // (The reservation holds the partner's rules row: the switch cannot move before this commits.)
        if (await partnerRankedEngine(partner, asSql(tx)) !== search.engine) throw new PartnerError('game_not_available');
        const [row] = await asSql(tx)<EntryRow[]>`
          INSERT INTO partner_ranked_entries
            (id, play_id, partner_slug, environment, partner_player_id, user_id, engine, search_id)
          VALUES (${entryId}, ${play.id}, ${partner.slug}, ${partner.environment}, ${partner.playerId}, ${partner.userId}, ${search.engine}, ${search.searchId ?? null})
          RETURNING *`;
        return toEntry(row);
      });
      return { entry: result, reused: false };
    } catch (error) {
      // A concurrent join reserved first: its open entry wins, this transaction (and its play) rolled back.
      if (isUniqueViolation(error) && attempt < 2) continue;
      throw error;
    }
  }
  throw new PartnerError('internal_error');
}

/** Plays a player gets back per day from searches or matches that ended without a result after an opponent was shown;
 *  beyond that they count as used, so cancelling until a favourable opponent appears does not pay. */
export const RANKED_RETURNS_AFTER_REVEAL_PER_DAY = 2;

/**
 * Records, before any lobby exists, that these Freecroco players are about to be shown an opponent. All or nothing:
 * every player must hold a searching entry, else nothing is recorded and false is returned. Callers fail closed (on
 * false nobody is shown anything and the searches go back), so no path — lobby state, reconnect, crash recovery — can
 * reveal an opponent without this record.
 */
export async function markPartnerRankedOpponentShown(userIds: string[]): Promise<boolean> {
  const wanted = [...new Set(userIds)];
  if (wanted.length === 0) return true;
  try {
    await sql.begin(async (t) => {
      const marked = await asSql(t)<{ user_id: string }[]>`
        UPDATE partner_ranked_entries
        SET opponent_shown_at = COALESCE(opponent_shown_at, clock_timestamp()), updated_at = clock_timestamp()
        WHERE user_id = ANY(${wanted}::uuid[]) AND state = 'searching'
        RETURNING user_id`;
      if (marked.length !== wanted.length) throw new PartnerError('play_not_active', 'A partner player has no searching ranked play');
    });
    return true;
  } catch (error) {
    logger.warn({ err: error, userIds: wanted }, 'Partner ranked opponent reveal not recorded; reveal refused');
    return false;
  }
}

/**
 * Records, before a pre-match teardown erases its evidence, which player ended the search (the one Freecroco player
 * who cancelled or went absent), on every given player's searching entry. A release that fails is retried by the
 * reconciler, which then still knows who left. Best effort: without it the daily allowance decides.
 */
export async function recordPartnerRankedLeaver(userIds: string[], leaverUserId: string): Promise<void> {
  if (userIds.length === 0) return;
  try {
    await sql`
      UPDATE partner_ranked_entries SET leaver_user_id = ${leaverUserId}, updated_at = clock_timestamp()
      WHERE user_id = ANY(${userIds}::uuid[]) AND state = 'searching'`;
  } catch (error) {
    logger.warn({ err: error, userIds, leaverUserId }, 'Partner ranked leaver not recorded');
  }
}

/**
 * Whether a play that ends without a result goes back. Before an opponent was shown it always does. After that: never
 * to the player known to have ended it; always to a player whose opponent is known to have ended it (recorded as
 * 'early_leave', so it never counts below); to anyone else only while under the daily allowance, which bounds every
 * path that cannot tell who left. A Kick Off match our server called off always goes back and never counts.
 */
async function returnsPlay(
  tx: Db,
  entry: EntryRow,
  who: { endedByThisPlayer?: boolean; endedByOpponent?: boolean; ourFault?: boolean },
): Promise<boolean> {
  if (entry.opponent_shown_at === null && entry.match_id === null && entry.room_match_id === null) return true;
  if (who.ourFault) return true;
  if (who.endedByThisPlayer) return false;
  if (who.endedByOpponent) return true;
  const [row] = await tx<{ n: number }[]>`
    SELECT count(*)::int AS n
    FROM partner_ranked_entries e
    JOIN partner_plays p ON p.id = e.play_id
    CROSS JOIN (SELECT partner_day FROM partner_plays WHERE id = ${entry.play_id}) day
    WHERE e.user_id = ${entry.user_id} AND e.id <> ${entry.id} AND e.refunded
      AND (e.opponent_shown_at IS NOT NULL OR e.match_id IS NOT NULL OR e.room_match_id IS NOT NULL)
      AND e.terminal_cause IS DISTINCT FROM 'early_leave'
      AND NOT (e.engine = 'kick_off' AND e.terminal_cause IS NOT DISTINCT FROM 'server_failure')
      AND p.partner_day = day.partner_day
      -- Entries are created on their play's Tbilisi day; the window only lets the (user_id, created_at) index serve it.
      AND e.created_at >= (day.partner_day::timestamp AT TIME ZONE 'Asia/Tbilisi') - interval '1 hour'
      AND e.created_at < (day.partner_day::timestamp AT TIME ZONE 'Asia/Tbilisi') + interval '25 hours'`;
  return (row?.n ?? 0) < RANKED_RETURNS_AFTER_REVEAL_PER_DAY;
}

/**
 * Ends a search that never became a match, with no event. Whether the play goes back is `returnsPlay`'s rule; `left`
 * says this player ended it (cancelled or went absent), `opponentLeft` that the opponent did. Only an entry still 'searching' is touched (only `playId`'s,
 * when given); a play already cancelled by a block stays used. `engine`: only a play waiting for that game (default: the old
 * quiz, whose callers know the player alone); `searchId`: only while that Kick Off search still holds it.
 */
export async function releasePartnerRankedSearch(
  userId: string,
  reason: string,
  playId?: string,
  opts: { left?: boolean; opponentLeft?: boolean; engine?: PartnerRankedEngine | 'any'; searchId?: string } = {},
): Promise<boolean> {
  const engine = opts.engine ?? 'quiz';
  let refund = true;
  const released = await partnerBegin(async (t) => {
    const tx = asSql(t);
    const [row] = await tx<EntryRow[]>`
      SELECT * FROM partner_ranked_entries
      WHERE user_id = ${userId} AND state = 'searching' ${playId ? tx`AND play_id = ${playId}` : tx``}
        ${engine === 'any' ? tx`` : tx`AND engine = ${engine}`} ${opts.searchId ? tx`AND search_id = ${opts.searchId}` : tx``}
      FOR UPDATE`;
    if (!row) return false;
    const [before] = await tx<{ state: string }[]>`SELECT state FROM partner_plays WHERE id = ${row.play_id}`;
    // A play the block already cancelled stays used and keeps its cause.
    const blocked = before?.state === 'cancelled';
    // Who left, as the caller knows it or as recorded before the teardown (a retried release by the reconciler).
    const left = opts.left ?? (row.leaver_user_id !== null && row.leaver_user_id === userId);
    const opponentLeft = opts.opponentLeft ?? (row.leaver_user_id !== null && row.leaver_user_id !== userId);
    refund = await returnsPlay(tx, row, { endedByThisPlayer: left, endedByOpponent: opponentLeft });
    const play = await cancelPlay(t, row.play_id, { refund, reason: refund ? 'search_cancelled' : 'left_before_match' });
    const cause = blocked ? 'blocked' : !refund || (opponentLeft && !left) ? 'early_leave' : 'search_cancelled';
    await tx`
      UPDATE partner_ranked_entries
      SET state = 'cancelled', terminal_cause = ${cause}, refunded = ${play.refunded},
          settled_at = clock_timestamp(), updated_at = clock_timestamp()
      WHERE id = ${row.id}`;
    return true;
  });
  if (released) logger.info({ userId, reason, refund }, 'Partner ranked search ended before a match');
  return released as boolean;
}

export type PartnerAdmission = { ok: true } | { ok: false; userId: string; reason: 'no_play' | 'blocked' | 'session_ended' };

/**
 * Before a partner match is created: every partner player still holds a
 * started play, is active, and has a live session. A failure aborts the draft.
 */
export async function checkPartnerRankedAdmission(userIds: string[]): Promise<PartnerAdmission> {
  for (const userId of userIds) {
    const [row] = await sql<{ play_state: string | null; status: string; live_sessions: number }[]>`
      SELECT pl.state AS play_state, p.status,
             (SELECT count(*)::int FROM partner_sessions s
              WHERE s.player_id = p.id AND s.state = 'redeemed' AND s.session_expires_at > clock_timestamp()) AS live_sessions
      FROM partner_players p
      LEFT JOIN partner_ranked_entries e ON e.user_id = p.user_id AND e.state = 'searching'
      LEFT JOIN partner_plays pl ON pl.id = e.play_id
      WHERE p.user_id = ${userId}`;
    if (!row) return { ok: false, userId, reason: 'no_play' };
    if (row.status !== 'active') return { ok: false, userId, reason: 'blocked' };
    if (row.play_state !== 'started') return { ok: false, userId, reason: 'no_play' };
    if (row.live_sessions === 0) return { ok: false, userId, reason: 'session_ended' };
  }
  return { ok: true };
}

/**
 * In the match-creation transaction: each partner player's 'searching' entry becomes 'playing' on this match. Throws
 * (rolling the match back) when a partner player has no started play left.
 */
export async function attachPartnerRankedEntriesInTx(
  t: TransactionSql,
  input: { matchId: string; lobbyId: string; userIds: string[]; engine?: PartnerRankedEngine; /** Kick Off: the search that brings each player. */ searchIds?: string[] },
): Promise<void> {
  const engine = input.engine ?? 'quiz';
  const tx = asSql(t);
  const found: Array<{ userId: string; slug: string; environment: string; waitMs: number }> = [];
  if (engine === 'kick_off') {
    // Held until this commits: once the partner is back on its old game, no Kick Off match begins.
    const on = await tx<{ ranked_engine: PartnerRankedEngine }[]>`
      SELECT v.ranked_engine FROM partner_config_versions v WHERE (v.partner_slug, v.environment) IN (
        SELECT partner_slug, environment FROM partner_ranked_entries WHERE user_id = ANY(${input.userIds}::uuid[]) AND state = 'searching')
      FOR SHARE OF v`;
    if (on.length !== 1 || on[0]!.ranked_engine !== 'kick_off') throw new PartnerError('game_not_available');
  }
  for (const [i, userId] of input.userIds.entries()) {
    const searchId = input.searchIds?.[i];
    const attached = await tx<{ id: string; partner_slug: string; environment: string; wait_ms: number }[]>`
      UPDATE partner_ranked_entries e
      SET state = 'playing', ${onMatch(tx, engine, input.matchId)}, lobby_id = ${input.lobbyId}, leaver_user_id = NULL,
          updated_at = clock_timestamp()
      FROM partner_plays pl
      WHERE e.user_id = ${userId} AND e.state = 'searching' AND pl.id = e.play_id AND pl.state = 'started'
        AND e.engine = ${engine} ${searchId ? tx`AND e.search_id = ${searchId}` : tx``}
      RETURNING e.id, e.partner_slug, e.environment,
        floor(extract(epoch FROM clock_timestamp() - e.created_at) * 1000)::float8 AS wait_ms`;
    if (attached.length !== 1) {
      throw new PartnerError('play_not_active', `Partner player ${userId} has no started ranked play for this match`);
    }
    const [entry] = attached;
    found.push({ userId, slug: entry!.partner_slug, environment: entry!.environment, waitMs: entry!.wait_ms });
  }
  if (found.length > 0) {
    const seated = await tx<{ user_id: string; is_ai: boolean | null; partner_slug: string | null }[]>`
      SELECT mp.user_id, u.is_ai, u.partner_slug
      FROM ${engine === 'kick_off' ? tx`room_seats` : tx`match_players`} mp LEFT JOIN users u ON u.id = mp.user_id
      WHERE mp.match_id = ${input.matchId}`;
    for (const f of found) {
      recordPartnerEvent(t, {
        event: 'partner_ranked_match_found',
        userId: f.userId,
        slug: f.slug,
        partnerEnvironment: f.environment,
        key: `${input.matchId}:${f.userId}`,
        properties: {
          game_id: 'ranked',
          engine,
          opponent_kind: opponentKind(seated.find((p) => p.user_id !== f.userId)),
          wait_ms: f.waitMs,
        },
      });
    }
  }
  // One statement, one snapshot: both players of the match are scored by the same version of the points table.
  await tx`
    UPDATE partner_ranked_entries e SET points_version = v.ranked_points_version
    FROM partner_config_versions v
    WHERE ${onMatch(tx, engine, input.matchId)} AND e.state = 'playing'
      AND v.partner_slug = e.partner_slug AND v.environment = e.environment`;
}

function causeLabel(cause: PartnerRankedCause): string {
  return cause.kind === 'pre_match_abort' ? 'search_cancelled' : cause.kind;
}

/** Turns the extra causes into the contract's table: a zero-interaction void and a pre-match abort return both plays. */
function asTableCause(cause: PartnerRankedCause): RankedTerminalCause {
  return cause.kind === 'no_contest' || cause.kind === 'pre_match_abort' ? { kind: 'server_failure' } : cause;
}

interface SettledSide extends RankedSideTally {
  isAi: boolean | null;
  partnerSlug: string | null;
}

/** The two sides of an ended match as stored, in seat order, and when it ended. */
async function sidesOf(tx: Db, engine: PartnerRankedEngine, matchId: string): Promise<{ endedAt: Date | null; sides: SettledSide[] }> {
  if (engine === 'kick_off') {
    const [match] = await tx<{ ended_at: Date | null; state: ZoneMatchState | null }[]>`
      SELECT ended_at, state FROM room_matches WHERE id = ${matchId}`;
    const seats = await tx<{ user_id: string; seat: number | null; is_ai: boolean | null; partner_slug: string | null }[]>`
      SELECT s.user_id, s.seat, u.is_ai, u.partner_slug FROM room_seats s LEFT JOIN users u ON u.id = s.user_id
      WHERE s.match_id = ${matchId} ORDER BY s.slot`;
    const tallies = kickOffTallies(match?.state ?? null, seats.map((r) => ({ userId: r.user_id, seat: r.seat })));
    return { endedAt: match?.ended_at ?? null, sides: tallies.map((t, i) => ({ ...t, isAi: seats[i]!.is_ai, partnerSlug: seats[i]!.partner_slug })) };
  }
  const [match] = await tx<{ ended_at: Date | null }[]>`SELECT ended_at FROM matches WHERE id = ${matchId}`;
  const players = await tx<{
    user_id: string; goals: number; penalty_goals: number; correct_answers: number; is_ai: boolean | null; partner_slug: string | null;
  }[]>`
    SELECT mp.user_id, mp.goals, mp.penalty_goals, mp.correct_answers, u.is_ai, u.partner_slug
    FROM match_players mp LEFT JOIN users u ON u.id = mp.user_id
    WHERE mp.match_id = ${matchId} ORDER BY mp.seat`;
  return {
    endedAt: match?.ended_at ?? null,
    sides: players.map((p) => ({
      userId: p.user_id, goals: p.goals, penaltyGoals: p.penalty_goals, correctAnswers: p.correct_answers, isAi: p.is_ai, partnerSlug: p.partner_slug,
    })),
  };
}

/** An end the caller could not name is read off the stored match. */
async function kickOffCauseOf(tx: Db, matchId: string): Promise<PartnerRankedCause> {
  const [match] = await tx<{ state: ZoneMatchState | null }[]>`SELECT state FROM room_matches WHERE id = ${matchId}`;
  return kickOffCause(match?.state ?? null, await kickOffSeats(tx, matchId));
}

const kickOffSeats = (tx: Db, matchId: string) => tx<KickOffSeat[]>`
  SELECT s.user_id AS "userId", s.seat, COALESCE(u.is_ai, false) AS "isBot" FROM room_seats s LEFT JOIN users u ON u.id = s.user_id
  WHERE s.match_id = ${matchId}`;

/**
 * Settles every partner player of a finished match inside the caller's result transaction: a score finishes the
 * play and queues its event (a play cancelled by a block gets none), a cancellation returns or keeps the play.
 * Idempotent: only entries still 'playing' are touched. Returns true when anything was settled.
 */
export async function settlePartnerRankedMatchInTx(
  t: TransactionSql,
  matchId: string,
  endedBy: PartnerRankedCause,
  engine: PartnerRankedEngine = 'quiz',
): Promise<boolean> {
  let cause = endedBy;
  const tx = asSql(t);
  const entries = await tx<EntryRow[]>`
    SELECT * FROM partner_ranked_entries WHERE ${onMatch(tx, engine, matchId)} AND state = 'playing' ORDER BY user_id FOR UPDATE`;
  if (entries.length === 0) return false;
  const { endedAt, sides } = await sidesOf(tx, engine, matchId);
  // Every partner player of the match holds exactly one ledger row; anything else must not settle half a match.
  const ledger = await tx<{ user_id: string }[]>`SELECT user_id FROM partner_ranked_entries WHERE ${onMatch(tx, engine, matchId)}`;
  const uncovered = sides.filter((p) => p.partnerSlug !== null && !ledger.some((e) => e.user_id === p.userId));
  if (uncovered.length > 0) {
    throw new Error(`Partner ranked match ${matchId} has partner players without a play: ${uncovered.map((p) => p.userId).join(',')}`);
  }

  // The block cancelled its play in the block's own transaction: that is the durable record that the blocked player
  // left (contract §5.5), whatever path ended the match afterwards (a crash may have skipped the block's forfeit).
  // The plays are locked before the result is decided (players first, as a block does): a block either is seen here, or
  // waits until both sides have been paid by the same result.
  await tx`SELECT 1 FROM partner_players WHERE id = ANY(${entries.map((e) => e.partner_player_id)}::uuid[]) ORDER BY id FOR SHARE`;
  const plays = await tx<{ id: string; state: string }[]>`
    SELECT id, state FROM partner_plays WHERE id = ANY(${entries.map((e) => e.play_id)}::uuid[]) ORDER BY id FOR UPDATE`;
  const blockedRows = entries.filter((e) => plays.some((p) => p.id === e.play_id && p.state === 'cancelled'));
  if (cause.kind === 'natural' && blockedRows.length === 1) {
    cause = { kind: 'left', leaverUserId: blockedRows[0]!.user_id };
  }
  // The other one left a player who had been blocked already, and was not told yet: both are gone.
  if (engine === 'kick_off' && blockedRows.length === 1 && 'leaverUserId' in cause && cause.leaverUserId !== blockedRows[0]!.user_id) {
    cause = { kind: 'both_dropped' };
  }
  const at = endedAt ?? undefined;

  let results: Map<string, RankedSideResult>;
  let maxScore: number | undefined;
  if (sides.length === 2) {
    const first = entries[0]!;
    const table = await rankedPointsVersion(
      { slug: first.partner_slug, environment: first.environment },
      first.points_version ?? FIRST_RANKED_POINTS_VERSION,
      tx,
    );
    results = rankedPartnerResult(sides as [SettledSide, SettledSide], asTableCause(cause), table);
    maxScore = rankedMaxScore(table);
  } else {
    logger.error({ matchId, engine, players: sides.length }, 'Partner ranked match without two players; plays returned');
    results = new Map(entries.map((e) => [e.user_id, { kind: 'cancel', refund: true }]));
  }

  for (const entry of entries) {
    const result: RankedSideResult = results.get(entry.user_id) ?? { kind: 'cancel', refund: true };
    if (result.kind === 'score') {
      const me = sides.find((p) => p.userId === entry.user_id);
      const opponent = sides.find((p) => p.userId !== entry.user_id);
      const play = await settlePartnerPlay(t, entry.play_id, result.score, at, maxScore, {
        endCause: causeLabel(cause),
        outcome: result.outcome,
        goalMargin: me && opponent ? me.goals - opponent.goals : undefined,
        opponentKind: opponentKind(opponent && { is_ai: opponent.isAi, partner_slug: opponent.partnerSlug }),
      });
      const blocked = play.state === 'cancelled';
      await tx`
        UPDATE partner_ranked_entries
        SET state = ${blocked ? 'cancelled' : 'settled'}, terminal_cause = ${blocked ? 'blocked' : causeLabel(cause)},
            outcome = ${result.outcome}, score = ${blocked ? null : play.score},
            settled_at = clock_timestamp(), updated_at = clock_timestamp()
        WHERE id = ${entry.id}`;
    } else {
      const leaver = 'leaverUserId' in cause ? cause.leaverUserId : null;
      const refund = result.refund && await returnsPlay(tx, entry, {
        endedByThisPlayer: leaver === entry.user_id,
        endedByOpponent: leaver !== null && leaver !== entry.user_id,
        ourFault: engine === 'kick_off' && cause.kind === 'server_failure',
      });
      const play = await cancelPlay(t, entry.play_id, { refund, reason: causeLabel(cause) });
      await tx`
        UPDATE partner_ranked_entries
        SET state = 'cancelled', terminal_cause = ${causeLabel(cause)}, refunded = ${play.refunded},
            settled_at = clock_timestamp(), updated_at = clock_timestamp()
        WHERE id = ${entry.id}`;
    }
  }
  logger.info({ matchId, engine, cause: causeLabel(cause), players: entries.length }, 'Partner ranked match settled');
  return true;
}

/**
 * The partner step of a match's terminal transaction. It runs in a savepoint: a failure must not keep the match from
 * ending, so the cause is staged on the entries instead and the reconciler settles them with it.
 */
export async function settlePartnerRankedMatchSafely(
  t: TransactionSql,
  matchId: string,
  cause: PartnerRankedCause,
  engine: PartnerRankedEngine = 'quiz',
): Promise<void> {
  try {
    await partnerSavepoint(t, (sp) => settlePartnerRankedMatchInTx(sp, matchId, cause, engine));
  } catch (error) {
    logger.error({ err: error, matchId, engine, cause: causeLabel(cause) }, 'Partner ranked settlement failed; cause staged for the reconciler');
    const leaver = 'leaverUserId' in cause ? cause.leaverUserId : null;
    await asSql(t)`
      UPDATE partner_ranked_entries
      SET terminal_cause = ${causeLabel(cause)}, leaver_user_id = ${leaver}, updated_at = clock_timestamp()
      WHERE ${onMatch(asSql(t), engine, matchId)} AND state = 'playing'`;
  }
}

/**
 * A Kick Off match of a partner just ended, in the transaction that stored its result. `cause`: how, when the final
 * state does not say (it ended at its ready gate, or the server called it off).
 */
export async function settlePartnerKickOffSafely(t: TransactionSql, matchId: string, state: unknown, cause?: PartnerRankedCause): Promise<void> {
  const how = cause ?? kickOffCause(state as ZoneMatchState | null, await kickOffSeats(asSql(t), matchId));
  await settlePartnerRankedMatchSafely(t, matchId, how, 'kick_off');
}

/** Whether a match carries partner provenance (matches.partner_pool set at creation). */
export function isPartnerMatch(match: { partner_pool?: string | null } | null | undefined): boolean {
  return match?.partner_pool != null;
}

/** Settles a match that ended outside a terminal transaction of ours (a raw abandon) or whose settlement failed. */
export async function reconcilePartnerRankedMatch(matchId: string, engine: PartnerRankedEngine = 'quiz'): Promise<boolean> {
  const settled = await partnerBegin(async (t) => {
    const tx = asSql(t);
    if (engine === 'kick_off') {
      const [room] = await tx<{ status: string }[]>`SELECT status FROM room_matches WHERE id = ${matchId} FOR UPDATE`;
      if (!room || (room.status !== 'completed' && room.status !== 'cancelled')) return false;
      const known = await stagedEnd(tx, engine, matchId);
      return settlePartnerRankedMatchInTx(t, matchId, known ?? await kickOffCauseOf(tx, matchId), engine);
    }
    const [match] = await tx<{ status: string; winner_user_id: string | null; state_payload: Record<string, unknown> | null }[]>`
      SELECT status, winner_user_id, state_payload FROM matches WHERE id = ${matchId} FOR UPDATE`;
    if (!match || match.status === 'active') return false;
    const cause = await stagedEnd(tx, engine, matchId) ?? derivedCause(match, await tx<{ user_id: string }[]>`
      SELECT user_id FROM match_players WHERE match_id = ${matchId}`);
    return settlePartnerRankedMatchInTx(t, matchId, cause);
  });
  if (settled) afterPartnerSettle();
  return settled as boolean;
}

/** The cause a failed settlement left on the match's entries. */
async function stagedEnd(tx: Db, engine: PartnerRankedEngine, matchId: string): Promise<PartnerRankedCause | null> {
  const [staged] = await tx<{ terminal_cause: string | null; leaver_user_id: string | null }[]>`
    SELECT terminal_cause, leaver_user_id FROM partner_ranked_entries
    WHERE ${onMatch(tx, engine, matchId)} AND state = 'playing' AND terminal_cause IS NOT NULL LIMIT 1`;
  return staged ? stagedCause(staged) : null;
}

function stagedCause(staged: { terminal_cause: string | null; leaver_user_id: string | null }): PartnerRankedCause {
  switch (staged.terminal_cause) {
    case 'natural':
    case 'both_dropped':
    case 'server_failure':
    case 'no_contest':
      return { kind: staged.terminal_cause };
    case 'search_cancelled':
      return { kind: 'pre_match_abort' };
    case 'left':
    case 'early_leave':
      if (staged.leaver_user_id) return { kind: staged.terminal_cause, leaverUserId: staged.leaver_user_id };
      return { kind: 'server_failure' };
    default:
      return { kind: 'server_failure' };
  }
}

/** Best reading of a terminal match without a staged cause: a forfeit has the loser as leaver; an abandon returns both. */
function derivedCause(
  match: { status: string; winner_user_id: string | null; state_payload: Record<string, unknown> | null },
  players: Array<{ user_id: string }>,
): PartnerRankedCause {
  if (match.status !== 'completed') return { kind: 'server_failure' };
  if (match.state_payload?.winnerDecisionMethod === 'forfeit' && match.winner_user_id) {
    const leaver = players.find((p) => p.user_id !== match.winner_user_id);
    if (leaver) return { kind: 'left', leaverUserId: leaver.user_id };
  }
  return { kind: 'natural' };
}

/** Open entries the reconciler looks at: matches that ended, and searches idle for a while. */
export async function listPartnerRankedReconcileWork(idleSearchSeconds: number): Promise<{
  endedMatchIds: string[];
  /** The same of Kick Off. */
  endedRoomMatchIds: string[];
  /** Plays a block cancelled while their match was running, the match still active (the block's forfeit was lost). */
  blockedInActiveMatch: Array<{ userId: string; playId: string }>;
  staleSearches: Array<{ userId: string; playId: string; staleSeconds: number }>;
}> {
  const ended = await sql<{ match_id: string }[]>`
    SELECT DISTINCT e.match_id FROM partner_ranked_entries e
    JOIN matches m ON m.id = e.match_id
    WHERE e.state = 'playing' AND m.status <> 'active'
    LIMIT 100`;
  const endedRooms = await sql<{ room_match_id: string }[]>`
    SELECT DISTINCT e.room_match_id FROM partner_ranked_entries e
    JOIN room_matches m ON m.id = e.room_match_id
    WHERE e.state = 'playing' AND m.status IN ('completed', 'cancelled')
    LIMIT 100`;
  const stale = await sql<{ user_id: string; play_id: string; stale_seconds: number }[]>`
    SELECT user_id, play_id, extract(epoch FROM clock_timestamp() - updated_at)::int AS stale_seconds
    FROM partner_ranked_entries
    WHERE state = 'searching' AND updated_at < clock_timestamp() - make_interval(secs => ${idleSearchSeconds})
    ORDER BY updated_at LIMIT 100`;
  const blocked = await sql<{ user_id: string; play_id: string }[]>`
    SELECT e.user_id, e.play_id FROM partner_ranked_entries e
    JOIN partner_plays pl ON pl.id = e.play_id
    LEFT JOIN matches m ON m.id = e.match_id
    LEFT JOIN room_matches rm ON rm.id = e.room_match_id
    WHERE e.state = 'playing' AND pl.state = 'cancelled' AND (m.status = 'active' OR rm.status IN ('ready', 'active'))
    LIMIT 100`;
  return {
    endedMatchIds: ended.map((r) => r.match_id),
    endedRoomMatchIds: endedRooms.map((r) => r.room_match_id),
    blockedInActiveMatch: blocked.map((r) => ({ userId: r.user_id, playId: r.play_id })),
    staleSearches: stale.map((r) => ({ userId: r.user_id, playId: r.play_id, staleSeconds: r.stale_seconds })),
  };
}

/** Seconds since a play's search was last seen alive; null once that search has ended. */
export async function partnerRankedSearchAge(playId: string): Promise<number | null> {
  const [row] = await sql<{ age: number }[]>`
    SELECT extract(epoch FROM clock_timestamp() - updated_at)::int AS age
    FROM partner_ranked_entries WHERE play_id = ${playId} AND state = 'searching'`;
  return row ? row.age : null;
}

/** Marks a still-searching entry as seen alive, so the idle sweep only returns plays that really stalled. Returns its
 *  play, or null when the player has no search open on a started play. */
export async function touchPartnerRankedSearch(userId: string): Promise<string | null> {
  const [row] = await sql<{ play_id: string }[]>`
    UPDATE partner_ranked_entries e SET updated_at = clock_timestamp()
    FROM partner_plays pl
    WHERE e.user_id = ${userId} AND e.state = 'searching' AND pl.id = e.play_id AND pl.state = 'started'
    RETURNING e.play_id`;
  return row?.play_id ?? null;
}

export interface PartnerRankedResult {
  playId: string;
  matchId: string | null;
  state: PartnerRankedEntryState;
  score: number | null;
  outcome: PartnerRankedEntry['outcome'];
  terminalCause: string | null;
  refunded: boolean;
}

/** This player's ranked play for a match of either game (the result screen polls it until the play is settled or cancelled). */
export async function getPartnerRankedResult(userId: string, matchId: string): Promise<PartnerRankedResult | null> {
  const [row] = await sql<EntryRow[]>`
    SELECT * FROM partner_ranked_entries WHERE user_id = ${userId} AND (match_id = ${matchId} OR room_match_id = ${matchId})`;
  if (!row) return null;
  return {
    playId: row.play_id,
    matchId: row.match_id ?? row.room_match_id,
    state: row.state,
    score: row.score,
    outcome: row.outcome,
    terminalCause: row.terminal_cause,
    refunded: row.refunded,
  };
}

/** Matches the two players already had against each other today, or on the day of a play either now waits with (Tbilisi
 *  days: a search can start before midnight and be paired after it). */
export async function countPartnerMatchesBetweenToday(userAId: string, userBId: string): Promise<number> {
  const [row] = await sql<{ n: number }[]>`
    WITH days AS (
      SELECT (clock_timestamp() AT TIME ZONE 'Asia/Tbilisi')::date AS day
      UNION SELECT w.partner_day FROM partner_ranked_entries e JOIN partner_plays w ON w.id = e.play_id
        WHERE e.user_id IN (${userAId}, ${userBId}) AND e.state = 'searching'
    )
    SELECT count(DISTINCT COALESCE(a.match_id, a.room_match_id))::int AS n
    FROM partner_ranked_entries a
    JOIN partner_ranked_entries b ON b.user_id = ${userBId} AND (b.match_id = a.match_id OR b.room_match_id = a.room_match_id)
      AND b.created_at > clock_timestamp() - interval '3 days'
    JOIN partner_plays p ON p.id = a.play_id
    JOIN partner_plays q ON q.id = b.play_id
    WHERE a.user_id = ${userAId} AND a.created_at > clock_timestamp() - interval '3 days'
      -- (Either play's day: two plays of one match can fall on either side of midnight.)
      AND (p.partner_day IN (SELECT day FROM days) OR q.partner_day IN (SELECT day FROM days))`;
  return row?.n ?? 0;
}

/** The names partner players are shown under (users.nickname of a partner player is an internal handle). */
export async function partnerDisplayNames(userIds: string[]): Promise<Map<string, string>> {
  if (userIds.length === 0) return new Map();
  const rows = await sql<{ user_id: string; display_name: string | null }[]>`
    SELECT user_id, display_name FROM partner_players WHERE user_id = ANY(${userIds}::uuid[])`;
  return new Map(rows.filter((r) => r.display_name).map((r) => [r.user_id, r.display_name!]));
}
