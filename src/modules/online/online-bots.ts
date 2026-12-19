import { sql } from '../../db/index.js';
import { tableReservationLive } from './online-tables.js';

/** A roster bot booked for a ranked room table (see seatTable): `holder` starts with this. */
export const ROOM_RESERVATION_HOLDER_PREFIX = 'room:';
export const isRoomReservationHolder = (holder: string): boolean => holder.startsWith(ROOM_RESERVATION_HOLDER_PREFIX);

/**
 * The reservation sweeper's rule for a room table's bot: its match lives in room_matches (never in `matches`, where
 * the ranked rule would read "no match" and free a bot that is still playing). Live table: the booking is extended.
 * Ended or gone: released (the table's own end normally released it already). Returns what was done.
 */
export async function reconcileRoomReservation(reservation: { bot_user_id: string; match_id: string | null; lobby_id?: string | null; fence: number }): Promise<'extended' | 'released' | 'unchanged'> {
  // An online table's bot is keyed by its seat (lobby_id), not the match: the table's row says whether it is live.
  if (reservation.match_id === null && reservation.lobby_id) return reconcileTableReservation({ ...reservation, lobby_id: reservation.lobby_id });
  const extended = await sql`
    UPDATE synthetic_bot_reservations r SET expires_at = clock_timestamp() + interval '4 hours', heartbeat_at = clock_timestamp()
    WHERE r.bot_user_id = ${reservation.bot_user_id} AND r.fence = ${reservation.fence}
      AND EXISTS (SELECT 1 FROM room_matches m WHERE m.id = r.match_id AND m.status IN ('ready', 'active'))`;
  if (extended.count > 0) return 'extended';
  const released = await sql`
    DELETE FROM synthetic_bot_reservations r
    WHERE r.bot_user_id = ${reservation.bot_user_id} AND r.fence = ${reservation.fence} AND r.holder LIKE 'room:%'
      AND NOT EXISTS (SELECT 1 FROM room_matches m WHERE m.id = r.match_id AND m.status IN ('ready', 'active'))`;
  return released.count > 0 ? 'released' : 'unchanged';
}

async function reconcileTableReservation(reservation: { bot_user_id: string; lobby_id: string; fence: number }): Promise<'extended' | 'released' | 'unchanged'> {
  if (await tableReservationLive(reservation.lobby_id)) {
    const extended = await sql`
      UPDATE synthetic_bot_reservations SET expires_at = clock_timestamp() + interval '4 hours', heartbeat_at = clock_timestamp()
      WHERE bot_user_id = ${reservation.bot_user_id} AND fence = ${reservation.fence}`;
    return extended.count > 0 ? 'extended' : 'unchanged';
  }
  const released = await sql`
    DELETE FROM synthetic_bot_reservations r
    WHERE r.bot_user_id = ${reservation.bot_user_id} AND r.fence = ${reservation.fence} AND r.holder LIKE 'room:%' AND r.match_id IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM room_online_tables t JOIN room_matches m ON m.id = t.match_id
        WHERE t.reservation_keys @> ARRAY[r.lobby_id] AND m.status IN ('ready', 'active'))`;
  return released.count > 0 ? 'released' : 'unchanged';
}
