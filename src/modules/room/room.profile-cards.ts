import { sql } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import { leaderboardClubs } from '../leaderboards/leaderboard-clubs.js';
import { botClub } from './games/zone-match/zone-match.seat-cards.js';
import type { RoomSeatCard } from './room.engine.js';

/**
 * What the Season 3 showdown of a 1v1 queue match shows of its players besides name and avatar: the profile's flag and
 * favourite club (no form: that is Kick Off's, which reads its own cards). Guests show neither; a computer player
 * without a club supports one made up from its id, the same one Kick Off shows.
 */

/** How long a snapshot waits for the read: the cards are optional, the snapshot is not. */
const WAIT_MS = 150;
const CACHE_MAX = 500;
const cache = new Map<string, Promise<Map<string, RoomSeatCard>>>();

async function load(seats: ReadonlyArray<{ user_id: string; is_ai?: boolean }>): Promise<Map<string, RoomSeatCard>> {
  const rows = await sql<Array<{ id: string; favorite_club: string | null; country: string | null; is_guest: boolean | null }>>`
    SELECT id, favorite_club, country, is_guest FROM users WHERE id = ANY(${seats.map((s) => s.user_id)}::uuid[])
  `;
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out = new Map<string, RoomSeatCard>();
  for (const seat of seats) {
    const row = byId.get(seat.user_id);
    const guest = !row || row.is_guest;
    const club = guest ? null : await leaderboardClubs.resolve(row.favorite_club).catch(() => null);
    out.set(seat.user_id, {
      form: [],
      clubId: club ?? (seat.is_ai ? botClub(seat.user_id) : null),
      country: guest ? null : row.country?.toUpperCase() ?? null,
    });
  }
  return out;
}

/** The match's cards, read once per replica; a read still running after `waitMs` (or failed) leaves them out of this snapshot. */
export async function profileCards(matchId: string, seats: ReadonlyArray<{ user_id: string; is_ai?: boolean }>, waitMs = WAIT_MS): Promise<Map<string, RoomSeatCard>> {
  let entry = cache.get(matchId);
  if (!entry) {
    entry = load(seats);
    cache.set(matchId, entry);
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    const read = await Promise.race([entry, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), waitMs); })]);
    return read ?? new Map();
  } catch (error) {
    if (cache.get(matchId) === entry) cache.delete(matchId);
    logger.warn({ err: error, matchId }, 'Room showdown profile cards unavailable');
    return new Map();
  } finally {
    clearTimeout(timer);
  }
}

/** Tests only. */
export const resetProfileCardCache = () => cache.clear();
