import { ConflictError, NotFoundError } from '../../core/errors.js';
import { sql, withStatementTimeout } from '../../db/index.js';
import { missingFor } from './harness.home-stock.js';
import { COUNTRY_META, GAME_META, nightLimits, type NightLimits } from './harness.local-desk.pure.js';
import { gaveWay } from './harness.rounds.js';

// The refill: a country whose own careers or line-ups last less than `local-content.floor` days for somebody who plays every day
// (harness.home-days.ts counts them) gets new ones without anybody asking. Each evening, when the editors have had their day, this
// writes orders (harness.refill_orders) for what they left of the night's limit; the football database's server hands in drafts for
// them (harness.refill_hand_in), and the line of the daily questions checks those like all others (harness.daily-types.ts). Nothing
// here reaches a player by itself. `local-content.refill.on` is its switch, and nothing of it runs while HQ is paused.

type Db = typeof sql;
export const REFILL_GAMES = ['careerPath', 'missingXi'] as const;
export type RefillGame = (typeof REFILL_GAMES)[number];
export const REFILL_KEY = 'local-content.refill.on';
/** The games a job brings drafts for. An order for any other would wait for nobody and take the night's places. */
const GAMES_KEY = 'local-content.refill.games';
const GAMES_MADE: readonly RefillGame[] = ['careerPath'];
/** Of the night's limit, what the refill leaves for the orders of people after it has written its own. */
const KEPT_FOR_PEOPLE = 5;
/** Georgia time. The night's limit is one number for the editors' orders and these, and the editors come first. */
const FROM_HOUR = 21;
/** What is asked from nobody any more when nobody has brought it in so many days. */
const OPEN_DAYS = 3; // harness.refill_hand_in refuses after the same
/** How long a game and country is left alone after an order that brought nothing: with more to choose from, and without. */
const REST = { more: 7, none: 30 } as const;
/** As harness.refill_orders has it. */
const MOST_AT_ONCE = 20;
const WRITE_MS = 5_000;
const DONE_ON = 'local-content.refill.day';
const ORDER_LOCK = 'local-desk-orders';

export interface RefillLine { game: RefillGame; market: string; days: number; /** A place a day takes so many. */ places: number; /** What the player with the fewest days has not had. */ softLeft: number; hardLeft: number }
export interface RefillOrder { game: RefillGame; market: string; wanted: number; days: number }
/**
 * Pure. What to order this evening: the emptiest first, as many as it lacks, inside the night's limits. `busy`: there is an order on
 * its way for it, or the last one brought nothing not long ago. `used`: what the night has had of the limits.
 */
export function planRefill(lines: readonly RefillLine[], { floor, limits, used, busy }: { floor: number; limits: NightLimits; used: number; busy: ReadonlySet<string> }): RefillOrder[] {
  let left = Math.max(0, limits.total - used - KEPT_FOR_PEOPLE);
  const out: RefillOrder[] = [];
  const short = lines.filter((l) => l.days < floor && !busy.has(`${l.game}|${l.market}`)).sort((a, b) => a.days - b.days || a.game.localeCompare(b.game) || a.market.localeCompare(b.market));
  for (const l of short) {
    const wanted = Math.min((floor - l.days) * l.places, limits.perCountry, left, MOST_AT_ONCE);
    if (wanted < 1) continue;
    out.push({ game: l.game, market: l.market, wanted, days: l.days });
    left -= wanted;
  }
  return out;
}

export interface UsedRow { game: string; market: string; total: number; own: number }
/**
 * What the night has used of its one limit: the editors' orders that are not cancelled, and cancelled ones whose work had begun; and
 * what HQ ordered by itself, but for what nobody brought. `own`: without campaigns.
 */
export const usedOn = (db: Db, day: string) => db<UsedRow[]>`
  SELECT game, market, sum(wanted)::int AS total, coalesce(sum(wanted) FILTER (WHERE NOT campaign), 0)::int AS own FROM (
    SELECT game, market, wanted, campaign_id IS NOT NULL AS campaign FROM harness.local_desk_orders WHERE night_day = ${day}::date AND (state <> 'cancelled' OR started_at IS NOT NULL)
    UNION ALL SELECT game, market, wanted, false FROM harness.refill_orders WHERE (created_at AT TIME ZONE 'Asia/Tbilisi')::date = ${day}::date AND state NOT IN ('cancelled', 'expired', 'nothing')) o
   GROUP BY game, market`;

/** Where the drafts of an order stand, by the last word of the line on each. One that came to nothing for no fault of its own is tried once more, so it is still on its way. (Of `harness.refill_orders o`.) */
const stands = (db: Db) => db`CROSS JOIN LATERAL (
  SELECT count(*)::int AS handed, (count(*) FILTER (WHERE q.status = 'published' AND EXISTS (SELECT 1 FROM daily_home_items h WHERE h.question_id = q.id AND h.market = o.market AND h.out_at IS NULL)))::int AS live,
         (count(*) FILTER (WHERE q.status = 'draft' AND (d.state IS NULL OR d.state IN ('judge', 'answer', 'facts', 'write', 'read', 'ready') OR (d.state = 'dropped' AND d.drops < 2))))::int AS checking
    FROM harness.refill_items x JOIN questions q ON q.id = x.question_id
    LEFT JOIN LATERAL (SELECT t.state, (SELECT count(*) FROM harness.type_drafts a WHERE a.question_id = x.question_id AND a.state = 'dropped') AS drops FROM harness.type_drafts t WHERE t.question_id = x.question_id ORDER BY t.created_at DESC LIMIT 1) d ON true
   WHERE x.order_id = o.id) i`;

export const refillOn = async (db: Db = sql, lock = false): Promise<boolean> => (await db`SELECT 1 FROM harness.policies WHERE key = ${REFILL_KEY} AND value = 'true'::jsonb ${lock ? db`FOR SHARE` : db``}`).length > 0;

const nameOf = (o: { game: RefillGame; market: string }) => `${GAME_META[o.game].name} in ${COUNTRY_META[o.market]?.name ?? o.market.toUpperCase()}`;

/** Orders that brought nothing are over: each is said once in HQ, and leaves its game and country alone for a while. */
async function closeDead(tx: Db, now: Date): Promise<void> {
  const rows = await tx<Array<{ id: string; game: RefillGame; market: string; state: 'open' | 'filled'; handed: number; more: number }>>`
    SELECT o.id, o.game, o.market, o.state, o.more, i.handed FROM harness.refill_orders o ${stands(tx)}
     WHERE (o.state = 'open' AND o.created_at < ${now}::timestamptz - make_interval(days => ${OPEN_DAYS})) OR (o.state = 'filled' AND i.handed > 0 AND i.live = 0 AND i.checking = 0) FOR UPDATE OF o`;
  for (const o of rows) {
    const rest = o.state === 'open' || o.more > 0 ? REST.more : REST.none;
    const reason = o.state === 'open' ? `Nobody brought any within ${OPEN_DAYS} days. Does the football database’s server run?` : `None of the ${o.handed} drafts is in the game: the checks refused them, or somebody took them out`;
    await tx`UPDATE harness.refill_orders SET state = ${o.state === 'open' ? 'expired' : 'refused'}, reason = ${reason}, rest_days = ${rest}, closed_at = ${now} WHERE id = ${o.id}`;
    await tx`INSERT INTO harness.events (type, level, message) VALUES ('local_refill', 'info', ${`${nameOf(o)}: ${reason.replace(/[.?]?$/, (end) => end || '.')} HQ orders none for it for ${rest} days.`})`;
  }
}

/** Why the last order brought nothing. `until`: HQ orders none for it before that. */
export interface RefillEnd { state: 'nothing' | 'refused' | 'expired' | 'cancelled'; reason: string; until: string }
/**
 * By game and country. What was `ordered` is all accounted for: not brought yet (`waiting`), never brought (`short`), being checked,
 * live, and `refused` (also what was taken out since).
 */
export interface RefillShown { game: RefillGame; market: string; ordered: number; waiting: number; short: number; checking: number; live: number; refused: number; ended: RefillEnd | null; /** The order nobody has brought anything for: it can be taken back. */ open: string | null; orderedAt: string }

export const refill = {
  /** Dead orders at every round; new ones once an evening. On one server. Null: not now. */
  async runDue(now = new Date()): Promise<RefillOrder[] | null> {
    if (!(await refillOn())) return null;
    const local = new Date(now.getTime() + 4 * 3_600_000);
    const day = local.toISOString().slice(0, 10);
    return withStatementTimeout(async (t) => {
      const tx = t as unknown as Db;
      // The lock an order by hand takes: both look at the night's limit. An editor never waits for this one.
      const [lock] = await tx<Array<{ got: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext(${ORDER_LOCK})) AS got`;
      if (!lock!.got) { gaveWay(); return null; }
      if (!(await refillOn(tx, true))) return null;
      await closeDead(tx, now);
      if (local.getUTCHours() < FROM_HOUR || (await tx`SELECT 1 FROM harness.policies WHERE key = ${DONE_ON} AND value = ${tx.json(day)}`).length) return null;
      const policies = new Map((await tx<Array<{ key: string; value: unknown }>>`SELECT key, value FROM harness.policies WHERE key IN ('local-content.floor', 'local_desk.per_night', 'local_desk.per_country_night', ${GAMES_KEY})`).map((r) => [r.key, r.value]));
      const listed = policies.get(GAMES_KEY);
      const games = Array.isArray(listed) ? REFILL_GAMES.filter((g) => listed.includes(g)) : GAMES_MADE;
      // Only what was counted lately: an old number orders for stock that came in since.
      const lines = await tx<RefillLine[]>`
        SELECT s.game, s.market, s.days_left AS days, greatest(1, harness.local_places(s.game)) AS places, coalesce(s.days_soft, 0) AS "softLeft", coalesce(s.days_hard, 0) AS "hardLeft"
          FROM harness.local_desk_summaries s
         WHERE s.game = ANY(${tx.array([...games])}::text[]) AND s.days_left IS NOT NULL AND s.days_counted_at > ${now}::timestamptz - interval '2 hours'`;
      // Not counted lately: it is looked at again in half an hour.
      if (lines.length === 0) return null;
      const busy = new Set((await tx<Array<{ key: string }>>`
        SELECT DISTINCT o.game || '|' || o.market AS key FROM harness.refill_orders o ${stands(tx)}
         WHERE o.state = 'open' OR (o.state = 'filled' AND i.checking > 0) OR (o.rest_days > 0 AND o.closed_at > ${now}::timestamptz - make_interval(days => o.rest_days))`).map((r) => r.key));
      const used = (await usedOn(tx, day)).reduce((n, r) => n + r.total, 0);
      const floor = policies.get('local-content.floor');
      const full = typeof floor === 'number' && floor > 0 ? Math.floor(floor) : 30;
      const orders = planRefill(lines, { floor: full, limits: nightLimits(policies), used, busy });
      for (const o of orders) {
        const line = lines.find((l) => l.game === o.game && l.market === o.market)!;
        // A hard one comes to a player every third day at most, so the job is told how many of each are lacking.
        const lacking = missingFor(line.softLeft, line.hardLeft, line.places, full);
        await tx`INSERT INTO harness.refill_orders (game, market, wanted, days_left, soft, hard, created_at) VALUES (${o.game}, ${o.market}, ${o.wanted}, ${o.days}, ${lacking.soft}, ${lacking.items - lacking.soft}, ${now})`;
      }
      await tx`INSERT INTO harness.policies (key, value, note) VALUES (${DONE_ON}, ${tx.json(day)}, 'Written by HQ itself: the last evening the refill looked') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
      return orders;
    }, WRITE_MS);
  },

  /** A person takes an order back that nobody has brought anything for. HQ does not order it again at once. */
  async cancel(orderId: string, by: string, now = new Date()): Promise<{ id: string; market: string }> {
    return withStatementTimeout(async (t) => {
      const tx = t as unknown as Db;
      const [o] = await tx<Array<{ game: RefillGame; market: string; state: string }>>`SELECT game, market, state FROM harness.refill_orders WHERE id = ${orderId}::uuid FOR UPDATE`;
      if (!o) throw new NotFoundError('Order not found.');
      if (o.state !== 'open') throw new ConflictError('This order is over already, or its drafts are being checked.');
      await tx`UPDATE harness.refill_orders SET state = 'cancelled', reason = ${`${by} took it back`.slice(0, 400)}, rest_days = ${REST.more}, closed_at = ${now} WHERE id = ${orderId}::uuid`;
      await tx`INSERT INTO harness.events (type, level, message) VALUES ('local_refill', 'info', ${`${nameOf(o)}: ${by} took HQ’s order back. HQ orders none for it for ${REST.more} days.`.slice(0, 1000)})`;
      return { id: orderId, market: o.market };
    }, WRITE_MS);
  },

  /** For the page: what HQ ordered by itself in the last 30 days, and what came of it. One that is open is there however old it is. */
  async shown(db: Db = sql): Promise<{ on: boolean; /** Whether the drafts are being checked now: HQ is not paused and the line is on. */ working: boolean; lines: RefillShown[] }> {
    const rows = await db<Array<Omit<RefillShown, 'orderedAt' | 'ended'> & { at: Date; last: { state: string; reason: string; until: string | null } }>>`
      SELECT o.game, o.market, sum(o.wanted)::int AS ordered, coalesce(sum(o.wanted) FILTER (WHERE o.state = 'open'), 0)::int AS waiting, coalesce(sum(greatest(0, o.wanted - i.handed)) FILTER (WHERE o.state <> 'open'), 0)::int AS short,
             sum(i.checking)::int AS checking, sum(i.live)::int AS live, sum(i.handed - i.checking - i.live)::int AS refused, (array_agg(o.id::text) FILTER (WHERE o.state = 'open'))[1] AS open, max(o.created_at) AS at,
             (array_agg(jsonb_build_object('state', o.state, 'reason', o.reason, 'until', o.closed_at + make_interval(days => o.rest_days)) ORDER BY o.created_at DESC))[1] AS last
        FROM harness.refill_orders o ${stands(db)}
       WHERE o.state = 'open' OR o.created_at > now() - interval '30 days' GROUP BY 1, 2`;
    const [line] = await db<Array<{ working: boolean }>>`
      SELECT NOT coalesce((SELECT paused FROM harness.settings WHERE id), true) AND coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = 'types.on'), false) AS working`;
    const on = await refillOn(db);
    return {
      on, working: on && line!.working,
      lines: rows.map(({ at, last, ...r }) => ({ ...r, ended: last.until && !['open', 'filled'].includes(last.state) ? { state: last.state as RefillEnd['state'], reason: last.reason, until: new Date(last.until).toISOString() } : null, orderedAt: at.toISOString() })),
    };
  },
};
