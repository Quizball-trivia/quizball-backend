import { sql } from '../../db/index.js';

/** A roster bot booked for a ranked room table (see seatTable): `holder` starts with this. */
export const ROOM_RESERVATION_HOLDER_PREFIX = 'room:';
export const isRoomReservationHolder = (holder: string): boolean => holder.startsWith(ROOM_RESERVATION_HOLDER_PREFIX);

/**
 * The reservation sweeper's rule for a room table's bot: its match lives in room_matches (never in `matches`, where
 * the ranked rule would read "no match" and free a bot that is still playing). Live table: the booking is extended.
 * Ended or gone: released (the table's own end normally released it already). Returns what was done.
 */
export async function reconcileRoomReservation(reservation: { bot_user_id: string; match_id: string | null; fence: number }): Promise<'extended' | 'released' | 'unchanged'> {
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
