/**
 * Where the player events come from. Each source reads the rows committed in a time window (`from` inclusive, `to`
 * exclusive); windows overlap, so a source must give the same thing the same key every time. Members only.
 */
import { sql } from '../../db/index.js';
import { quitOf } from '../play/play.history.repo.js';
import { TIER_NAMES, tierOf } from '../rank/rank.formula.js';
import { MIN_PLAY_MS } from '../rewards/rewards.rules.js';
import { isCelebration, repairCoins } from '../rewards/streak.rules.js';
import { streakRule } from '../rewards/streak.service.js';
import { MIN_STREAK, streakMoments } from './streak-moments.js';
import type { PlayerEvent } from './player-events.types.js';

type Tx = typeof sql;
/** `since`: when this source was first read. */
export interface Window { since: Date; from: Date; to: Date }

/** `u`: a joined users row that is a real member in good standing. */
const isMember = (tx: Tx) => tx`(NOT (u.is_guest OR u.is_ai OR u.is_seed OR u.is_banned OR u.is_deleted)
  AND u.deleted_at IS NULL AND u.pending_deletion_at IS NULL AND u.partner_slug IS NULL AND u.role <> 'partner_staff')`;

/** A finish that was really played (a walk-out, or a game too short to count, is not one). */
const wasPlayed = (tx: Tx) => tx`(f.outcome <> 'not_eligible' OR f.reason = 'friend_room')`;

const GAME_NAMES: Readonly<Record<string, string>> = {
  football_grid: 'tic_tac_toe', zone_match: 'quiz_match', grid: 'grid_daily',
};
const FIRST_GAME_WITHIN_MS = 365 * 86_400_000;

/** One name per game, whichever table named it: 'ranked:zone_match', 'dc:missingXi' and 'tenable_daily' included. */
export function gameName(key: string): string {
  const name = key.replace(/^(?:ranked|dc):/, '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().replace(/_daily$/, '');
  return GAME_NAMES[name] ?? name;
}

async function accounts(tx: Tx, w: Window): Promise<PlayerEvent[]> {
  // Language and country are not here: they are still being chosen when the row is seconds old. Read them from users.
  const rows = await tx<Array<{ id: string; at: Date; played: boolean }>>`
    SELECT u.id, u.created_at AS at,
           EXISTS (SELECT 1 FROM guest_journeys g WHERE g.linked_user_id = u.id AND g.first_play_at IS NOT NULL) AS played
      FROM users u
     WHERE u.created_at >= ${w.from} AND u.created_at < ${w.to}
       AND NOT u.is_ai AND NOT u.is_seed AND NOT u.is_guest AND NOT u.is_deleted AND ${isMember(tx)}`;
  return rows.map((r) => ({
    key: `account_created:${r.id}`, userId: r.id, event: 'account_created', occurredAt: r.at, props: { played_as_guest: r.played },
  }));
}

/** `ref`: the match or run, unique over every game. `good` is null where not every game says who won. */
interface PlayedRow { user_id: string; ref: string; at: Date; game_key: string; mode: 'friends' | 'ranked' | 'online' | 'daily' | 'solo'; good: boolean | null; signed_up: Date }

/** Everything the rewards count: daily and solo games, and every rated match. */
const countedGames = (tx: Tx, w: Window) => tx<PlayedRow[]>`
  WITH picked AS (SELECT DISTINCT user_id, ref FROM reward_finishes WHERE created_at >= ${w.from} AND created_at < ${w.to})
  -- One match can be recorded by its game and, seconds later, by its rank: the window finds the match, then all its rows are read.
  SELECT p.user_id, p.ref, max(f.finished_at) AS at, (array_agg(f.game_key ORDER BY f.source))[1] AS game_key, u.created_at AS signed_up,
         CASE WHEN bool_or(f.reason IS NOT DISTINCT FROM 'friend_room') THEN 'friends' WHEN bool_or(f.kind = 'ranked' OR a.match_id IS NOT NULL) THEN 'ranked'
              WHEN bool_or(f.source IN ('ttt', 'auction')) THEN 'online' WHEN bool_or(f.kind = 'daily' OR f.source = 'buscaminas') THEN 'daily' ELSE 'solo' END AS mode,
         CASE WHEN NOT bool_or(f.reason IS NOT DISTINCT FROM 'friend_room') THEN bool_or(f.good) END AS good
    FROM picked p
    JOIN reward_finishes f ON f.user_id = p.user_id AND f.ref = p.ref AND f.created_at >= ${w.from}::timestamptz - interval '1 hour'
    JOIN users u ON u.id = p.user_id
    -- A rated Auction is known as such even when its rank is settled late.
    LEFT JOIN rated_admissions a ON a.source = 'auction' AND a.match_id = CASE WHEN f.source = 'auction' THEN f.ref::uuid END
   WHERE ${isMember(tx)}
   GROUP BY p.user_id, p.ref, u.created_at
  HAVING bool_or(${wasPlayed(tx)})`;

/** Someone leaving in the first seconds is no game for the one who stayed, as the rewards see it too. */
const lastedLongEnough = (tx: Tx, m: 'm' | 'd') => tx`${tx(m)}.ended_at - ${tx(m)}.started_at >= ${MIN_PLAY_MS} * interval '1 millisecond'`;

/** Rooms the rewards never see: with friends, and unrated online tables. Whoever walked out, or was taken out for idling, did not finish. */
async function unratedRooms(tx: Tx, w: Window): Promise<PlayedRow[]> {
  // A leaver can still share their team's first place, so only a first place that stayed needs no closer look.
  const rows = await tx<Array<PlayedRow & { version: number; seat: number; place: number | null; withdrawn: boolean; state: unknown }>>`
    SELECT s.user_id, m.id::text AS ref, m.ended_at AS at, m.game AS game_key, u.created_at AS signed_up,
           CASE WHEN m.origin = 'queue' THEN 'online' ELSE 'friends' END AS mode, NULL::boolean AS good,
           m.engine_version AS version, s.seat, s.place, CASE WHEN s.place IS DISTINCT FROM 1 OR l.withdrawn THEN m.state END AS state, l.withdrawn
      FROM room_matches m JOIN room_seats s ON s.match_id = m.id AND s.admitted JOIN users u ON u.id = s.user_id
     CROSS JOIN LATERAL (SELECT COALESCE(m.result->'standings' @> jsonb_build_array(jsonb_build_object('userId', s.user_id, 'withdrawn', true)), false) AS withdrawn) l
     WHERE m.ended_at >= ${w.from} AND m.ended_at < ${w.to} AND m.status = 'completed' AND ${lastedLongEnough(tx, 'm')} AND ${isMember(tx)}
       AND NOT EXISTS (SELECT 1 FROM rated_admissions a WHERE a.source = 'room' AND a.match_id = m.id)`;
  return rows.filter((r) => (r.place === 1 && !r.withdrawn) || !(quitOf(r.game_key, r.version, r.state, r.seat) ?? r.withdrawn));
}

const duels = (tx: Tx, w: Window) => tx<PlayedRow[]>`
  SELECT p.user_id, d.id::text AS ref, d.ended_at AS at, d.game AS game_key, 'friends' AS mode, NULL::boolean AS good, u.created_at AS signed_up
    FROM duel_matches d JOIN duel_participants p ON p.match_id = d.id JOIN users u ON u.id = p.user_id
   WHERE d.ended_at >= ${w.from} AND d.ended_at < ${w.to} AND d.status = 'completed' AND ${lastedLongEnough(tx, 'd')} AND ${isMember(tx)}
     AND (d.result->>'leftSeat') IS DISTINCT FROM p.seat::text`;

/** The older match table: Tic Tac Toe with friends, Party Quiz, and the old Quiz Match the phone app still plays. */
const olderMatches = (tx: Tx, w: Window) => tx<PlayedRow[]>`
  -- A friends' best of 3, 5 or 7 is one game: its last board stands for it. A rematch is a new series.
  SELECT p.user_id, m.id::text AS ref, m.ended_at AS at,
         CASE m.game_variant WHEN 'football_grid' THEN 'football_grid' WHEN 'friendly_party_quiz' THEN 'party_quiz' ELSE 'quiz_match' END AS game_key,
         CASE WHEN m.mode = 'ranked' THEN 'ranked' ELSE 'friends' END AS mode,
         CASE WHEN m.mode = 'ranked' THEN COALESCE(m.winner_user_id = p.user_id, false) END AS good, u.created_at AS signed_up
    FROM matches m JOIN match_players p ON p.match_id = m.id JOIN users u ON u.id = p.user_id
    LEFT JOIN football_grid_matches g ON g.match_id = m.id
    LEFT JOIN football_grid_series s ON s.id = g.series_id
   -- There is no index by end; no match lasts two hours.
   WHERE m.started_at >= ${w.from}::timestamptz - interval '2 hours' AND m.started_at < ${w.to} AND m.ended_at >= ${w.from} AND m.ended_at < ${w.to}
     AND m.status = 'completed' AND NOT m.is_dev AND m.partner_pool IS NULL AND m.mode <> 'auction' AND ${isMember(tx)}
     AND (COALESCE(s.format, 'single') = 'single' OR (s.closed_at IS NOT NULL AND s.last_advanced_match_id = m.id))
     AND (s.game_index > 1 OR ${lastedLongEnough(tx, 'm')})
     AND (m.game_variant <> 'football_grid' OR (g.origin <> 'random' AND NOT (g.status = 'cancelled' AND m.winner_user_id IS NULL)))
     AND NOT (m.winner_user_id IS DISTINCT FROM p.user_id
       AND (g.status IS NOT DISTINCT FROM 'forfeited' OR (g.match_id IS NULL AND m.state_payload->>'winnerDecisionMethod' IS NOT DISTINCT FROM 'forfeit')))
     AND NOT COALESCE(m.state_payload->'droppedUserIds' ? p.user_id::text, false)`;

async function games(tx: Tx, w: Window): Promise<PlayerEvent[]> {
  const rows = [...await countedGames(tx, w), ...await unratedRooms(tx, w), ...await duels(tx, w), ...await olderMatches(tx, w)].sort((a, b) => a.at.getTime() - b.at.getTime());
  const started = new Set<string>();
  return rows.flatMap((r): PlayerEvent[] => {
    const props = { game: gameName(r.game_key), mode: r.mode, ...(r.good === null ? {} : { good_result: r.good }) };
    const finished: PlayerEvent = { key: `game_finished:${r.user_id}:${r.ref}`, userId: r.user_id, event: 'game_finished', occurredAt: r.at, props };
    // Only for members whose every game has been read; the key keeps it to the first. After a year that key may be gone.
    const age = r.at.getTime() - r.signed_up.getTime();
    if (r.signed_up < w.since || age > FIRST_GAME_WITHIN_MS || started.has(r.user_id)) return [finished];
    started.add(r.user_id);
    return [finished, {
      key: `first_game_completed:${r.user_id}`, userId: r.user_id, event: 'first_game_completed', occurredAt: r.at,
      props: { ...props, minutes_since_signup: Math.max(0, Math.round(age / 60_000)) },
    }];
  });
}

/** The streak lengths of `rows` up to and including their day: played days joined by the days a freeze or repair kept. */
async function lengthsAt(tx: Tx, rows: ReadonlyArray<{ userId: string; day: string }>): Promise<Map<string, number>> {
  if (rows.length === 0) return new Map();
  const lengths = await tx<Array<{ user_id: string; day: string; length: number }>>`
    SELECT q.user_id, q.day::text AS day, r.length
      FROM jsonb_to_recordset(${tx.json(rows.map((r) => ({ user_id: r.userId, day: r.day })))}) AS q(user_id uuid, day date)
      CROSS JOIN LATERAL (
        SELECT (count(*) FILTER (WHERE d.won))::int AS length
          FROM (SELECT a.local_day, a.won, a.local_day + (row_number() OVER (ORDER BY a.local_day DESC))::int AS run
                  FROM (SELECT local_day, true AS won FROM streak_days WHERE user_id = q.user_id AND local_day <= q.day
                        UNION ALL
                        SELECT local_day, false FROM streak_cover_days WHERE user_id = q.user_id AND local_day <= q.day) a) d
         WHERE d.run = q.day + 1) r`;
  return new Map(lengths.map((r) => [`${r.user_id}:${r.day}`, r.length]));
}

async function streakDays(tx: Tx, w: Window): Promise<PlayerEvent[]> {
  const rows = await tx<Array<{ userId: string; day: string; at: Date }>>`
    SELECT s.user_id AS "userId", s.local_day::text AS day, s.first_at AS at
      FROM streak_days s JOIN users u ON u.id = s.user_id
     WHERE s.created_at >= ${w.from} AND s.created_at < ${w.to} AND ${isMember(tx)}`;
  const lengths = await lengthsAt(tx, rows);
  return rows.flatMap((r): PlayerEvent[] => {
    const days = lengths.get(`${r.userId}:${r.day}`) ?? 1;
    // The first day starts a streak; there is nothing to extend yet.
    if (days < 2) return [];
    return [{
      key: `streak_extended:${r.userId}:${r.day}`, userId: r.userId, event: 'streak_extended', occurredAt: r.at,
      props: { days, milestone: isCelebration(days) },
    }];
  });
}

async function repairs(tx: Tx, w: Window): Promise<PlayerEvent[]> {
  const rows = await tx<Array<{ key: string; user_id: string; at: Date; days: number | null }>>`
    SELECT l.key, l.user_id, l.created_at AS at, (l.detail->>'days')::int AS days
      FROM streak_ledger l JOIN users u ON u.id = l.user_id
     WHERE l.kind = 'repair' AND l.created_at >= ${w.from} AND l.created_at < ${w.to} AND ${isMember(tx)}`;
  return rows.map((r): PlayerEvent => ({
    key: `streak_repaired:${r.key}`, userId: r.user_id, event: 'streak_repaired', occurredAt: r.at,
    props: r.days == null ? {} : { days: r.days },
  }));
}

async function friendRequests(tx: Tx, w: Window): Promise<PlayerEvent[]> {
  const rows = await tx<Array<{ sender: string; user_id: string; at: Date }>>`
    SELECT r.sender_user_id AS sender, r.receiver_user_id AS user_id, r.created_at AS at
      FROM friend_requests r JOIN users u ON u.id = r.receiver_user_id
     WHERE r.created_at >= ${w.from} AND r.created_at < ${w.to} AND r.status = 'pending' AND ${isMember(tx)}`;
  // A request already answered needs no telling. Once a day per sender, however often the request is taken back and sent again.
  return rows.map((r) => ({
    key: `friend_request_received:${r.user_id}:${r.sender}:${r.at.toISOString().slice(0, 10)}`,
    userId: r.user_id, event: 'friend_request_received', occurredAt: r.at, props: {},
  }));
}

async function friendships(tx: Tx, w: Window): Promise<PlayerEvent[]> {
  const rows = await tx<Array<{ id: string; user_id: string; at: Date; asked: boolean }>>`
    SELECT f.id, u.id AS user_id, f.created_at AS at, COALESCE(q.sender_user_id = u.id, false) AS asked
      FROM friendships f JOIN users u ON u.id IN (f.user_low_id, f.user_high_id)
      LEFT JOIN LATERAL (
        SELECT r.sender_user_id FROM friend_requests r
         WHERE r.status = 'accepted' AND r.sender_user_id IN (f.user_low_id, f.user_high_id) AND r.receiver_user_id IN (f.user_low_id, f.user_high_id)
         ORDER BY r.created_at DESC LIMIT 1) q ON true
     WHERE f.created_at >= ${w.from} AND f.created_at < ${w.to} AND ${isMember(tx)}`;
  return rows.map((r) => ({
    key: `friend_added:${r.id}:${r.user_id}`, userId: r.user_id, event: 'friend_added', occurredAt: r.at, props: { sent_the_request: r.asked },
  }));
}

/** A charge for something already owned is given back, so it is not a purchase. */
const wasDelivered = (tx: Tx, p: 'p' | 'b') => tx`(${tx(p)}.grant_result IS NULL
  OR NOT (${tx(p)}.grant_result ?| ARRAY['duplicateOf', 'redundantOf'] OR ${tx(p)}.grant_result @> '{"nothingLeft": true}'))`;

async function purchases(tx: Tx, w: Window): Promise<PlayerEvent[]> {
  // Real money only.
  const rows = await tx<Array<{ id: string; user_id: string; at: Date; slug: string; type: string; amount_cents: number; currency: string; first: boolean }>>`
    SELECT p.id, p.user_id, p.fulfilled_at AS at, s.slug, s.type, p.amount_cents, p.currency,
           NOT EXISTS (SELECT 1 FROM store_purchases b WHERE b.user_id = p.user_id AND b.status IN ('completed', 'refunded')
                          AND b.currency <> 'coins' AND ${wasDelivered(tx, 'b')} AND (b.fulfilled_at, b.id) < (p.fulfilled_at, p.id)) AS first
      FROM store_purchases p JOIN users u ON u.id = p.user_id JOIN store_products s ON s.id = p.product_id
     WHERE p.status = 'completed' AND p.currency <> 'coins' AND p.fulfilled_at >= ${w.from} AND p.fulfilled_at < ${w.to}
       AND ${wasDelivered(tx, 'p')}
       AND ${isMember(tx)}`;
  return rows.map((r) => ({
    key: `purchase_completed:${r.id}`, userId: r.user_id, event: 'purchase_completed', occurredAt: r.at,
    props: { product: r.slug, product_type: r.type, amount_cents: r.amount_cents, currency: r.currency, first_purchase: r.first },
  }));
}

async function ranks(tx: Tx, w: Window): Promise<PlayerEvent[]> {
  // Placed members only (`placement_game_no` is null once placed): before that their division is hidden.
  const rows = await tx<Array<{ user_id: string; game_key: string; season_id: number; old_rp: number; new_rp: number; at: Date }>>`
    SELECT c.rated_user_id AS user_id, c.game_key, c.season_id, c.old_rp, c.new_rp, c.event_at AS at
      FROM rating_changes c JOIN users u ON u.id = c.rated_user_id
     WHERE c.subject_kind = 'user' AND c.placement_game_no IS NULL AND c.old_rp <> c.new_rp
       AND c.created_at >= ${w.from} AND c.created_at < ${w.to} AND ${isMember(tx)}
     ORDER BY c.event_at`;
  return rows.flatMap((r): PlayerEvent[] => {
    const from = tierOf(r.game_key, r.old_rp);
    const to = tierOf(r.game_key, r.new_rp);
    if (from === to) return [];
    const up = TIER_NAMES.indexOf(to) > TIER_NAMES.indexOf(from);
    // A player going up and down over one line is told once a season that they made it, and at most once a day that they fell.
    const once = `${r.user_id}:${r.game_key}:${r.season_id}:${to}`;
    return [{
      key: up ? `rank_promoted:${once}` : `rank_demoted:${once}:${r.at.toISOString().slice(0, 10)}`,
      userId: r.user_id, event: up ? 'rank_promoted' : 'rank_demoted', occurredAt: r.at,
      props: { game: gameName(r.game_key), division: to, previous_division: from },
    }];
  });
}

const LOOKBACK_DAYS = 14;

/** The streaks of members who may be away: no row says a day was missed, so they are worked out from the clock. */
export async function streakStandings(tx: Tx, since: Date, now: Date): Promise<PlayerEvent[]> {
  if (streakRule() !== 'sky_shot') return [];
  const rows = await tx<Array<{
    user_id: string; last_day: string; covers: string[]; frozen: string[]; freezes: number; lost_run_end: string | null; lost_day: string | null; time_zone: string;
  }>>`
    WITH recent AS (
      SELECT user_id, max(local_day) AS last_day FROM streak_days
       WHERE local_day >= ${now}::timestamptz::date - ${LOOKBACK_DAYS}::int GROUP BY user_id)
    SELECT r.user_id, r.last_day::text AS last_day, p.freezes::int AS freezes, p.lost_run_end::text AS lost_run_end, p.lost_day::text AS lost_day,
           COALESCE(z.time_zone, 'UTC') AS time_zone,
           ARRAY(SELECT c.local_day::text FROM streak_cover_days c WHERE c.user_id = r.user_id AND c.local_day > r.last_day) AS covers,
           -- A repair writes the freezes it used too: that is the repair's news.
           ARRAY(SELECT c.local_day::text FROM streak_cover_days c WHERE c.user_id = r.user_id AND c.kind = 'freeze' AND c.local_day >= ${now}::timestamptz::date - 3
                    AND NOT EXISTS (SELECT 1 FROM streak_ledger l WHERE l.user_id = c.user_id AND l.kind = 'repair' AND l.created_at = c.created_at)) AS frozen
      FROM recent r JOIN users u ON u.id = r.user_id JOIN streak_profiles p ON p.user_id = r.user_id
      LEFT JOIN reward_profiles z ON z.user_id = r.user_id
     WHERE ${isMember(tx)}
       AND NOT EXISTS (SELECT 1 FROM reward_pending q WHERE q.user_id = r.user_id)`;
  const found = rows.flatMap((r) => streakMoments({
    lastDay: r.last_day, covers: r.covers, frozen: r.frozen, freezes: r.freezes, lostRunEnd: r.lost_run_end, lostDay: r.lost_day, timeZone: r.time_zone,
  }, now).filter((moment) => moment.kind === 'at_risk' || moment.at >= since).map((moment) => ({ userId: r.user_id, day: moment.runDay, moment })));
  const lengths = await lengthsAt(tx, found);
  return found.flatMap(({ userId, day, moment }): PlayerEvent[] => {
    const days = lengths.get(`${userId}:${day}`) ?? 0;
    if (days < MIN_STREAK) return [];
    const key = `streak_${moment.kind}:${userId}:${moment.day}`;
    switch (moment.kind) {
      case 'at_risk':
        return [{ key, userId, event: 'streak_at_risk', occurredAt: now, props: { days, hours_left: moment.hoursLeft } }];
      case 'freeze_used':
        return [{ key, userId, event: 'streak_freeze_used', occurredAt: moment.at, props: { days, freezes_left: moment.freezesLeft } }];
      case 'lost':
        return [{ key, userId, event: 'streak_lost', occurredAt: moment.at, props: { days, repair_coins: repairCoins(days), repair_until: moment.repairUntil.toISOString() } }];
    }
  });
}

export const SOURCES = { accounts, games, streakDays, repairs, friendRequests, friendships, purchases, ranks } as const;
export type SourceName = keyof typeof SOURCES;
