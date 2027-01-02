import { sql, withStatementTimeout } from '../../db/index.js';
import { nightLimits, type NightLimits } from './harness.local-desk.pure.js';

// The refill: a country whose own careers or line-ups last less than `local-content.floor` days for somebody who plays every day
// (harness.home-days.ts counts them) gets new ones without anybody asking. Each morning this writes orders (harness.refill_orders),
// the football database's server hands in drafts for them (harness.refill_hand_in), and the line of the daily questions checks
// those like all others (harness.daily-types.ts). Nothing here reaches a player by itself. `local-content.refill.on` is its switch.

type Db = typeof sql;
export const REFILL_GAMES = ['careerPath', 'missingXi'] as const;
export type RefillGame = (typeof REFILL_GAMES)[number];
export const REFILL_KEY = 'local-content.refill.on';
/** Georgia time: after the night's look at what is ready. */
const FROM_HOUR = 6;
/** Where nothing good could be made, it is not asked again for so long. */
const REST_DAYS = 30;
/** As harness.refill_orders has it. */
const MOST_AT_ONCE = 20;
const WRITE_MS = 15_000;
const DONE_ON = 'local-content.refill.day';

export interface RefillLine { game: RefillGame; market: string; days: number; /** A place a day takes so many. */ places: number }
export interface RefillOrder { game: RefillGame; market: string; wanted: number; days: number }
/**
 * Pure. What to order this morning: the emptiest first, as many as it lacks, inside the night's limits. `busy`: there is an order on
 * its way for it, or nothing could be made for it lately. `used`: what the night has had of the limits.
 */
export function planRefill(lines: readonly RefillLine[], { floor, limits, used, busy }: { floor: number; limits: NightLimits; used: number; busy: ReadonlySet<string> }): RefillOrder[] {
  let left = Math.max(0, limits.total - used);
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

/** An order that is waiting for drafts, or whose drafts are still being checked. (Of `harness.refill_orders o`.) */
const underWay = (db: Db) => db`(o.state = 'open' OR EXISTS (SELECT 1 FROM harness.refill_items i JOIN questions q ON q.id = i.question_id AND q.status = 'draft' LEFT JOIN harness.type_drafts d ON d.question_id = i.question_id
  WHERE i.order_id = o.id AND (d.id IS NULL OR d.state IN ('judge', 'answer', 'facts', 'write', 'read', 'ready'))))`;

export const refillOn = async (db: Db = sql, lock = false): Promise<boolean> => (await db`SELECT 1 FROM harness.policies WHERE key = ${REFILL_KEY} AND value = 'true'::jsonb ${lock ? db`FOR SHARE` : db``}`).length > 0;

export interface RefillShown { game: RefillGame; market: string; ordered: number; waiting: number; checking: number; live: number; refused: number; nothing: string | null; orderedAt: string }

export const refill = {
  /** Once a morning, on one server. Null: not now. */
  async runDue(now = new Date()): Promise<RefillOrder[] | null> {
    const local = new Date(now.getTime() + 4 * 3_600_000);
    const day = local.toISOString().slice(0, 10);
    if (local.getUTCHours() < FROM_HOUR || !(await refillOn())) return null;
    return withStatementTimeout(async (t) => {
      const tx = t as unknown as Db;
      // The same lock an order by hand takes: both look at the night's limit.
      await tx`SELECT pg_advisory_xact_lock(hashtext('local-desk-orders'))`;
      if (!(await refillOn(tx, true)) || (await tx`SELECT 1 FROM harness.policies WHERE key = ${DONE_ON} AND value = ${tx.json(day)}`).length) return null;
      const policies = new Map((await tx<Array<{ key: string; value: unknown }>>`SELECT key, value FROM harness.policies WHERE key IN ('local-content.floor', 'local_desk.per_night', 'local_desk.per_country_night')`).map((r) => [r.key, r.value]));
      // Only what was counted this morning: an old number orders for stock that came in since.
      const lines = await tx<RefillLine[]>`
        SELECT s.game, s.market, s.days_left AS days, greatest(1, harness.local_places(s.game)) AS places FROM harness.local_desk_summaries s
         WHERE s.game = ANY(${tx.array([...REFILL_GAMES])}::text[]) AND s.days_left IS NOT NULL AND s.days_counted_at > ${now}::timestamptz - interval '2 hours'`;
      // Not counted yet today: it is looked at again in half an hour.
      if (lines.length === 0) return null;
      const busy = new Set((await tx<Array<{ key: string }>>`
        SELECT DISTINCT o.game || '|' || o.market AS key FROM harness.refill_orders o WHERE ${underWay(tx)} OR (o.state = 'nothing' AND o.closed_at > ${now}::timestamptz - make_interval(days => ${REST_DAYS}))`).map((r) => r.key));
      const [{ used }] = await tx<[{ used: number }]>`
        SELECT (SELECT coalesce(sum(wanted), 0) FROM harness.local_desk_orders WHERE night_day = ${day}::date AND (state <> 'cancelled' OR started_at IS NOT NULL))::int
             + (SELECT coalesce(sum(wanted), 0) FROM harness.refill_orders WHERE (created_at AT TIME ZONE 'Asia/Tbilisi')::date = ${day}::date)::int AS used`;
      const floor = policies.get('local-content.floor');
      const orders = planRefill(lines, { floor: typeof floor === 'number' && floor > 0 ? Math.floor(floor) : 30, limits: nightLimits(policies), used, busy });
      for (const o of orders) await tx`INSERT INTO harness.refill_orders (game, market, wanted, days_left) VALUES (${o.game}, ${o.market}, ${o.wanted}, ${o.days})`;
      await tx`INSERT INTO harness.policies (key, value, note) VALUES (${DONE_ON}, ${tx.json(day)}, 'Written by HQ itself: the last morning the refill looked') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
      return orders;
    }, WRITE_MS);
  },

  /** For the page: what HQ ordered by itself in the last 30 days, and what came of it. */
  async shown(db: Db = sql): Promise<{ on: boolean; lines: RefillShown[] }> {
    const rows = await db<Array<Omit<RefillShown, 'orderedAt'> & { at: Date }>>`
      SELECT o.game, o.market, sum(o.wanted)::int AS ordered, coalesce(sum(o.wanted) FILTER (WHERE o.state = 'open'), 0)::int AS waiting, coalesce(sum(i.checking), 0)::int AS checking, coalesce(sum(i.live), 0)::int AS live, coalesce(sum(i.refused), 0)::int AS refused,
             (array_agg(CASE WHEN o.state = 'nothing' THEN o.reason END ORDER BY o.created_at DESC))[1] AS nothing, max(o.created_at) AS at
        FROM harness.refill_orders o CROSS JOIN LATERAL (
          SELECT count(*) FILTER (WHERE q.status = 'published') AS live, count(*) FILTER (WHERE q.status <> 'published' AND (d.id IS NULL OR d.state IN ('judge', 'answer', 'facts', 'write', 'read', 'ready'))) AS checking, count(*) FILTER (WHERE q.status <> 'published' AND d.state IN ('refused', 'dropped', 'undone')) AS refused
            FROM harness.refill_items x JOIN questions q ON q.id = x.question_id LEFT JOIN LATERAL (SELECT id, state FROM harness.type_drafts WHERE question_id = x.question_id ORDER BY created_at DESC LIMIT 1) d ON true WHERE x.order_id = o.id) i
       WHERE o.created_at > now() - interval '30 days' GROUP BY 1, 2`;
    return { on: await refillOn(db), lines: rows.map(({ at, ...r }) => ({ ...r, orderedAt: at.toISOString() })) };
  },
};
