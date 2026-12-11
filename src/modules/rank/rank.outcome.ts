import type { TransactionSql } from '../../db/index.js';
import { db, rankLayerReadyIn } from './rank.db.js';
import { roomEngineFor } from '../room/room.registry.js';
import type { RoomResult } from '../room/room.types.js';
import type { RatedAdmissionRow, RatedOutcome } from './rank.types.js';

export interface SeatFacts { user_id: string; seat: number | null; admitted: boolean; left_at?: Date | null }

/**
 * A finished 1v1 room match as a rated outcome, from what its runtime stored. Pure.
 *
 * - Completed: the engine's places decide (equal places are a draw). Every rated engine ranks a seat that quit below the
 *   one that stayed; the loser forfeited when the engine says it quit while the match was open (`forfeited`), not when
 *   it merely left after the result was settled (it keeps its place, and its loss is an ordinary one).
 * - Cancelled after it started with exactly one seat gone: that seat forfeits (an engine may cancel an early leave).
 * - Never started: no contest, whether a seat never showed up (`no_show`) or walked out of the ready gate
 *   (`left_before_start`; told apart so repeated dodging can be seen). Both gone, or ended by the server: no contest.
 */
export function outcomeFromRoom(
  admission: Pick<RatedAdmissionRow, 'seats'>,
  finish: { status: 'completed' | 'cancelled'; state: unknown; result: RoomResult | null },
  seats: ReadonlyArray<SeatFacts>,
  /** Per engine seat: it quit while the match was open (the engine's own word); null when the engine does not say. */
  quit: readonly boolean[] | null = null,
): RatedOutcome {
  const admittedIds = admission.seats.map((s) => s.userId);
  if (admittedIds.length !== 2) return { kind: 'no_contest', cause: 'invalid' };
  const state = finish.state as { status?: unknown } | null;
  const status = state && Array.isArray(state.status) ? (state.status as unknown[]) : null;
  const playing = seats.filter((s) => s.admitted && s.seat !== null && admittedIds.includes(s.user_id));
  if (!status || playing.length !== 2) {
    return { kind: 'no_contest', cause: seats.some((s) => admittedIds.includes(s.user_id) && s.left_at) ? 'left_before_start' : 'no_show' };
  }
  const gone = playing.filter((s) => status[s.seat!] === 'withdrawn').map((s) => s.user_id);
  if (finish.status === 'completed' && finish.result?.reason === 'score') {
    const rows = playing.map((s) => finish.result!.standings.find((r) => r.userId === s.user_id));
    if (rows.some((r) => !r)) return { kind: 'no_contest', cause: 'invalid' };
    const [a, b] = rows as Array<NonNullable<(typeof rows)[number]>>;
    // Both seats flagged by the engine (neither played): nobody is handed a win.
    if (quit && quit[a.seat] === true && quit[b.seat] === true) return { kind: 'no_contest', cause: 'both_left' };
    if (a.place === b.place) {
      return { kind: 'result', cause: 'score', sides: [a, b].map((r) => ({ userId: r.userId, result: 'draw' as const, forfeit: false, points: r.points })) };
    }
    const winner = a.place < b.place ? a : b;
    const loser = winner === a ? b : a;
    // A loser who walked out before the match was decided forfeited; one who left after it was settled just lost.
    const forfeit = quit ? quit[loser.seat] === true : loser.withdrawn && !winner.withdrawn;
    return {
      kind: 'result', cause: forfeit ? 'forfeit' : 'score',
      sides: [{ userId: winner.userId, result: 'win', forfeit: false, points: winner.points }, { userId: loser.userId, result: 'loss', forfeit, points: loser.points }],
    };
  }
  if (gone.length === 1) {
    const stayed = playing.find((s) => s.user_id !== gone[0])!.user_id;
    return { kind: 'result', cause: 'forfeit', sides: [{ userId: stayed, result: 'win', forfeit: false, points: 0 }, { userId: gone[0], result: 'loss', forfeit: true, points: 0 }] };
  }
  return { kind: 'no_contest', cause: gone.length === 2 ? 'both_left' : 'cancelled' };
}

/**
 * Called by the room runtime in the transaction that ends a match: a rated match (one with an admission) gets its
 * immutable outcome and its place in the settlement queue here, and its roster bot is free again. A match without an
 * admission is not rated and nothing is written. Idempotent (a second end of the same match changes nothing).
 * Returns true when an outcome was queued.
 */
export async function recordRoomOutcomeTx(
  tx: TransactionSql,
  matchId: string,
  finish: { status: 'completed' | 'cancelled'; state: unknown; result: RoomResult | null },
): Promise<boolean> {
  // A database without the rank layer yet (a server started before its migration) has no rated match.
  if (!(await rankLayerReadyIn(tx))) return false;
  const [admission] = await db(tx)<Array<Pick<RatedAdmissionRow, 'game_key' | 'seats' | 'season_id'>>>`
    SELECT game_key, seats, season_id FROM rated_admissions WHERE source = 'room' AND match_id = ${matchId}`;
  if (!admission) return false;
  const inserted = await writeRoomOutcomeTx(tx, matchId, admission, finish);
  // The bot's seat is over: it may be picked again (its rank row is serialised by the settlement's own locks).
  await db(tx)`DELETE FROM synthetic_bot_reservations WHERE match_id = ${matchId} AND holder LIKE 'room:%'`;
  return inserted;
}

/**
 * Writes a rated room match's outcome row once (the finishing transaction, or the reconciler repairing a match that
 * ended without one), dated by when the match ended, and counts a walk-out at the ready gate for whoever walked (no
 * penalty yet: the pilot shows whether people dodge with it). False when the row was there already.
 */
export async function writeRoomOutcomeTx(
  tx: TransactionSql,
  matchId: string,
  admission: Pick<RatedAdmissionRow, 'game_key' | 'seats' | 'season_id'>,
  finish: { status: 'completed' | 'cancelled'; state: unknown; result: RoomResult | null },
): Promise<boolean> {
  const built = await buildRoomOutcome(tx, matchId, admission, finish);
  const inserted = await db(tx)`
    INSERT INTO rated_outcomes (source, match_id, game_key, seat_user_ids, outcome, finished_at)
    VALUES ('room', ${matchId}, ${admission.game_key}, ${admission.seats.map((s) => s.userId)}::uuid[], ${db(tx).json(built.outcome as never)}, COALESCE(${built.endedAt}, clock_timestamp()))
    ON CONFLICT (source, match_id) DO NOTHING`;
  if (inserted.count > 0 && built.outcome.kind === 'no_contest' && built.outcome.cause === 'left_before_start') {
    const left = await db(tx)<Array<{ user_id: string }>>`SELECT user_id FROM room_seats WHERE match_id = ${matchId} AND left_at IS NOT NULL`;
    await db(tx)`
      INSERT INTO rank_gate_leaves (user_id, game_key, season_id, leaves)
      SELECT u, ${admission.game_key}, ${admission.season_id}, 1 FROM unnest(${left.map((l) => l.user_id)}::uuid[]) AS u
      ON CONFLICT (user_id, game_key, season_id) DO UPDATE SET leaves = rank_gate_leaves.leaves + 1, last_left_at = now()`;
  }
  return inserted.count > 0;
}

/**
 * The outcome of a rated room match from its stored facts (the same for the finishing transaction and for the
 * reconciler that repairs a match ended without one): the seats, the engine's word on who quit while it was open, and
 * how long it was played (a result nobody played for pays no coins: see the settlement).
 */
export async function buildRoomOutcome(
  tx: TransactionSql,
  matchId: string,
  admission: Pick<RatedAdmissionRow, 'seats'>,
  finish: { status: 'completed' | 'cancelled'; state: unknown; result: RoomResult | null },
): Promise<{ outcome: RatedOutcome; endedAt: Date | null }> {
  const seats = await db(tx)<SeatFacts[]>`SELECT user_id, seat, admitted, left_at FROM room_seats WHERE match_id = ${matchId}`;
  const [match] = await db(tx)<Array<{ game: string; engine_version: number; started_at: Date | null; ended_at: Date | null; now: Date }>>`
    SELECT game, engine_version, started_at, ended_at, clock_timestamp() AS now FROM room_matches WHERE id = ${matchId}`;
  const engine = match ? roomEngineFor(match.game, match.engine_version) : null;
  let quit: boolean[] | null = null;
  try {
    quit = finish.state && engine?.forfeited ? engine.forfeited(finish.state as never) : null;
  } catch {
    quit = null;
  }
  let outcome = outcomeFromRoom(admission, finish, seats, quit);
  // How much each side really played (the payout's participation rule reads it); a game that does not say leaves it out.
  if (outcome.kind === 'result' && finish.state && engine?.participation) {
    try {
      const played = engine.participation(finish.state as never);
      const seatOf = new Map(seats.map((seat) => [seat.user_id, seat.seat]));
      outcome = { ...outcome, sides: outcome.sides.map((side) => {
        const p = played[seatOf.get(side.userId) ?? -1];
        return p ? { ...side, turns: p.total === null ? null : { attempted: p.attempted, total: p.total }, scored: p.scored || side.points > 0 } : side;
      }) };
    } catch { /* the outcome stands without it */ }
  }
  const playedMs = match?.started_at ? Math.max(0, (match.ended_at ?? match.now).getTime() - match.started_at.getTime()) : 0;
  let units: number | null = null;
  if (outcome.kind === 'result' && finish.state && engine?.unitsPlayed) {
    try { units = engine.unitsPlayed(finish.state as never); } catch { units = null; }
  }
  return { outcome: outcome.kind === 'result' ? { ...outcome, playedMs, ...(units !== null ? { units } : {}) } : outcome, endedAt: match?.ended_at ?? null };
}
