import { sql } from '../../db/index.js';
import { kickOffPoolId, kickOffStatPoolId } from '../room/content-checks.js';

// Where a question the agents published is now. "Live" in the harness means only that it is in the question bank; whether
// players meet it is decided by its category and by Kick Off's own checks.

type Db = typeof sql;

/**
 * kick_off: Kick Off asks it. bank: published in an open category, so the games that ask the bank can.
 * country: one country's players get it in their daily games, whatever its category says (harness.local_item_open).
 * hidden: published in a category no game offers yet. off: not published (taken out since, or still a draft).
 */
export type Place = 'kick_off' | 'bank' | 'country' | 'hidden' | 'off';
/** How many of an order's published questions are where. Together they are all of them. */
export interface Places { kickOff: number; bank: number; country: number; hidden: number; off: number }

/** Where one question is, as a scalar SQL expression. Kick Off deals its own pool, but not a country's category that is closed. */
export const placeSql = (db: Db, questionId: ReturnType<Db>) => db`(
  SELECT CASE
      WHEN NOT coalesce(pc.market_only AND NOT pc.is_active, false)
       AND EXISTS (SELECT 1 FROM public.room_pool kp WHERE kp.game = 'zone_match' AND kp.enabled AND kp.item_id IN (${kickOffPoolId(db`px.id`)}, ${kickOffStatPoolId(db`px.id`)})) THEN 'kick_off'
      WHEN pq.status IS DISTINCT FROM 'published' THEN 'off'
      WHEN pc.is_active AND pq.visibility = 'public' THEN 'bank'
      WHEN EXISTS (SELECT 1 FROM public.daily_home_items h WHERE h.question_id = px.id AND h.ready_at IS NOT NULL AND h.out_at IS NULL
                      AND EXISTS (SELECT 1 FROM public.daily_challenge_configs s WHERE s.challenge_type = h.challenge_type AND s.is_active)
                      AND harness.local_places(h.challenge_type) > 0 AND harness.local_country_on(h.market) AND harness.local_item_open(h.challenge_type, h.market, px.id)) THEN 'country'
      ELSE 'hidden' END
    FROM (SELECT ${questionId} AS id) px LEFT JOIN public.questions pq ON pq.id = px.id LEFT JOIN public.categories pc ON pc.id = pq.category_id)`;

/** One row per item `i` with its `place`; null while it is not published. OFFSET 0: worked out once, not once per count. */
export const placeOfItem = (db: Db) => db`LATERAL (SELECT CASE WHEN i.stage IN ('live', 'resting') THEN ${placeSql(db, db`i.question_id`)} END AS place OFFSET 0)`;

/** The counts of a grouped query that joined `placeOfItem` as `w`. */
export const placeCounts = (db: Db) => db`
  (count(*) FILTER (WHERE w.place = 'kick_off'))::int AS in_kick_off, (count(*) FILTER (WHERE w.place = 'bank'))::int AS in_bank,
  (count(*) FILTER (WHERE w.place = 'country'))::int AS in_country, (count(*) FILTER (WHERE w.place = 'hidden'))::int AS in_hidden, (count(*) FILTER (WHERE w.place = 'off'))::int AS not_published`;
export interface PlaceRow { in_kick_off: number; in_bank: number; in_country: number; in_hidden: number; not_published: number }

/** Pure: those counts as the pages read them. */
export const placesOf = (r: PlaceRow): Places => ({ kickOff: r.in_kick_off, bank: r.in_bank, country: r.in_country, hidden: r.in_hidden, off: r.not_published });
