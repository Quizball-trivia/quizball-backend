import { createHash } from 'node:crypto';
import { sql } from '../../../../db/index.js';
import { logger } from '../../../../core/logger.js';
import { leaderboardClubs } from '../../../leaderboards/leaderboard-clubs.js';

/**
 * What a Quiz Match seat card shows besides the name and avatar: the player's form and their club's crest.
 *
 * Form: the last FORM_LENGTH completed queue matches (origin 'queue'; friends rooms don't count), newest first,
 * W/D/L from the player's side. A match won or lost by a walkover (the other left or went idle) counts like any other:
 * the engine already places the leaver second. Cancelled matches never count.
 * Country: the profile's, for the flag on the versus screen.
 * Club: the canonical id (the leaderboard's CLUB board, the web catalogue's `getClub`) of the profile's favourite club.
 */
export type FormResult = 'W' | 'D' | 'L';
export const FORM_LENGTH = 3;

export interface SeatCard {
  form: FormResult[];
  clubId: string | null;
  /** The profile's country (two letters); null: none set. */
  country: string | null;
}

/** One finished match from a seat's side: its place and the other seat's (both first = a draw). */
export function formResultOf(place: number, otherPlace: number | null): FormResult {
  if (place > 1) return 'L';
  return otherPlace === 1 ? 'D' : 'W';
}

/** Public catalogue clubs a bot may support, the big ones listed more than once (more fans). */
export const BOT_CLUBS: readonly string[] = [
  'real-madrid-cf', 'real-madrid-cf', 'fc-barcelona', 'fc-barcelona', 'manchester-united', 'manchester-united',
  'liverpool', 'liverpool', 'manchester-city', 'arsenal', 'chelsea', 'tottenham-hotspur', 'newcastle-united',
  'atletico-de-madrid', 'sevilla-fc', 'valencia-cf', 'athletic-club', 'juventus', 'ac-milan', 'inter-milan',
  'ssc-napoli', 'as-roma', 'fc-bayern-munich', 'fc-bayern-munich', 'borussia-dortmund', 'bayer-04-leverkusen',
  'paris-saint-germain', 'olympique-de-marseille', 'olympique-lyonnais', 'galatasaray', 'fenerbahce', 'besiktas',
  'trabzonspor', 'afc-ajax', 'psv-eindhoven', 'sl-benfica', 'fc-porto', 'sporting-cp', 'celtic', 'rangers',
  'boca-juniors', 'river-plate', 'flamengo', 'corinthians', 'sao-paulo-fc', 'santos-fc', 'fc-dinamo-tbilisi',
];

const seeded = (key: string) => {
  const bytes = createHash('sha256').update(key).digest();
  return (i: number) => bytes[i] / 256;
};

/**
 * A bot's card: bots are never marked as bots, so theirs reads like a player's, made up from the bot (its club) and
 * the match (its form) — the same on every screen and every replica, never stored. Each bot gets its own strength; a
 * queue match is never drawn (a level score goes to penalties), so neither is a bot's.
 */
export function botSeatCard(botUserId: string, matchId: string): SeatCard {
  const unit = seeded(`zone-form:${botUserId}:${matchId}`);
  const length = unit(0) < 0.8 ? 3 : unit(0) < 0.9 ? 2 : 1;
  const winRate = 0.3 + unit(1) * 0.35;
  const form = Array.from({ length }, (_, i): FormResult => (unit(2 + i) < winRate ? 'W' : 'L'));
  const club = seeded(`zone-club:${botUserId}`);
  return { form, clubId: BOT_CLUBS[Math.floor(club(0) * BOT_CLUBS.length)], country: null };
}

/**
 * Each user's form and favourite club in one statement. `before`: only matches created before this one (a match's
 * form never changes while it is played or after); null = up to now.
 */
export async function loadSeatCards(userIds: readonly string[], before: string | null): Promise<Map<string, SeatCard>> {
  const out = new Map<string, SeatCard>();
  if (userIds.length === 0) return out;
  const rows = await sql<Array<{ user_id: string; favorite_club: string | null; country: string | null; is_guest: boolean | null; place: number | null; other_place: number | null }>>`
    SELECT u.user_id, p.favorite_club, p.country, p.is_guest, f.place, f.other_place
    FROM unnest(${[...userIds]}::uuid[]) AS u(user_id)
    LEFT JOIN users p ON p.id = u.user_id
    LEFT JOIN LATERAL (
      SELECT s.place, m.created_at,
             (SELECT o.place FROM room_seats o WHERE o.match_id = s.match_id AND o.user_id <> s.user_id AND o.admitted LIMIT 1) AS other_place
      FROM room_seats s
      JOIN room_matches m ON m.id = s.match_id
      LEFT JOIN lobbies l ON l.id = m.lobby_id
      WHERE s.user_id = u.user_id AND s.admitted AND s.place IS NOT NULL
        AND m.game = 'zone_match' AND m.status = 'completed'
        -- A queue match: marked so since matches carry their origin; older ones by their (unpurged) ranked lobby.
        AND (m.origin = 'queue' OR (m.origin IS NULL AND l.mode = 'ranked'))
        ${before ? sql`AND m.id <> ${before} AND m.created_at < (SELECT created_at FROM room_matches WHERE id = ${before})` : sql``}
      ORDER BY m.created_at DESC
      LIMIT ${FORM_LENGTH}
    ) f ON true
    ORDER BY u.user_id, f.created_at DESC
  `;
  for (const r of rows) {
    let card = out.get(r.user_id);
    if (!card) {
      // A club that doesn't resolve (free text from an old profile, or the alias table unreadable) shows no crest.
      const clubId = r.is_guest ? null : await leaderboardClubs.resolve(r.favorite_club).catch(() => null);
      card = { form: [], clubId, country: r.is_guest ? null : r.country?.toUpperCase() ?? null };
      out.set(r.user_id, card);
    }
    if (r.place !== null) card.form.push(formResultOf(r.place, r.other_place));
  }
  return out;
}

/** Per match: its seats' cards, read once per replica (they never change for that match). */
const cache = new Map<string, Promise<Map<string, SeatCard>>>();
const CACHE_MAX = 500;
const EMPTY: SeatCard = { form: [], clubId: null, country: null };
/** How long a snapshot waits for a read in flight: the cards are optional, the snapshot (the ready gate's) is not. */
export const SEAT_CARD_WAIT_MS = 250;

const PENDING = Symbol('pending');
function within<T>(work: Promise<T>, ms: number): Promise<T | typeof PENDING> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([work, new Promise<typeof PENDING>((resolve) => { timer = setTimeout(() => resolve(PENDING), ms); })])
    .finally(() => clearTimeout(timer));
}

/**
 * The cards of a match's seats. Bots get made-up ones for what they have none of; everyone else (guests included: they have a users row) their
 * own. A read still running after `waitMs` leaves every seat out of this answer (the snapshot goes without them
 * and a later one carries them); a failed read too, and it is tried again on the next snapshot. Never throws.
 */
export async function seatCards(
  matchId: string, seats: ReadonlyArray<{ user_id: string; is_ai?: boolean }>, waitMs = SEAT_CARD_WAIT_MS,
): Promise<Map<string, SeatCard>> {
  let entry = cache.get(matchId);
  if (!entry) {
    entry = loadSeatCards(seats.map((s) => s.user_id), matchId);
    cache.set(matchId, entry);
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  }
  let known: Map<string, SeatCard> | null;
  try {
    const read = await within(entry, waitMs);
    known = read === PENDING ? null : read;
  } catch (error) {
    if (cache.get(matchId) === entry) cache.delete(matchId);
    logger.warn({ err: error, matchId }, 'Zone match seat cards unavailable');
    known = null;
  }
  const out = new Map<string, SeatCard>();
  // Every seat's card arrives in the same snapshot: a computer player's showing first would set it apart.
  if (!known) return out;
  for (const s of seats) {
    if (s.is_ai) {
      // A roster player supports the club on its profile and, with enough matches behind it, shows its own form.
      const own = known?.get(s.user_id);
      const made = botSeatCard(s.user_id, matchId);
      out.set(s.user_id, { form: own && own.form.length >= FORM_LENGTH ? own.form : made.form, clubId: own?.clubId ?? made.clubId, country: own?.country ?? null });
    }
    else out.set(s.user_id, known.get(s.user_id) ?? EMPTY);
  }
  return out;
}

/** Tests only. */
export const resetSeatCardCache = () => cache.clear();
