import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../../core/errors.js';
import { sql, withStatementTimeout } from '../../db/index.js';
import {
  COUNTRY_META,
  DESK_MAKERS,
  GAME_META,
  MAX_ITEMS_PER_GAME_COUNTRY_NIGHT,
  MAX_ITEMS_PER_NIGHT,
  checkNightlyOrderCap,
  deskIdeaPlanSchema,
  orderStage,
  type LocalDeskConfirmIdeaBody,
  type LocalDeskCreateOrderBody,
  type LocalDeskDeclineIdeaBody,
  type OrderableGame,
} from './harness.local-desk.pure.js';

// Local desk: the morning's ideas and the orders. The page only asks; what makes a question out of an order are the jobs
// of harness.local_desk_jobs (migration 20261231280000), which the agents' worker takes.

type Db = typeof sql;
interface Actor { id: string; name: string; isAdmin: boolean }
const WRITE_MS = 10_000;
const ORDER_LOCK = 'local-desk-orders';
/** The worker says every few minutes what it can make. */
const MAKER_SEEN = '30 minutes';
const IDEAS_ON_PAGE = 5;

/** Georgian calendar day: the nightly limit counts by it. */
const georgiaDay = (now = new Date()) => new Date(now.getTime() + 4 * 3_600_000).toISOString().slice(0, 10);

async function ordersOn(db: Db = sql): Promise<boolean> {
  const [row] = await db<Array<{ on: boolean }>>`SELECT harness.local_desk_open() AS on`;
  return row?.on === true;
}
async function assertOpen(): Promise<void> {
  if (!(await ordersOn())) throw new ConflictError('Orders and ideas are not open yet.');
}

/** The games a running worker can make now. */
async function makersRunning(db: Db = sql): Promise<OrderableGame[]> {
  const rows = await db<Array<{ skill: string }>>`
    SELECT skill FROM harness.worker_skills WHERE skill = ANY(${db.array(Object.values(DESK_MAKERS))}::text[]) AND seen_at > now() - ${MAKER_SEEN}::interval`;
  return (Object.keys(DESK_MAKERS) as OrderableGame[]).filter((g) => rows.some((r) => r.skill === DESK_MAKERS[g]));
}

interface UsedRow { game: string; market: string; total: number }
/** What the night has used: every order that is not cancelled, and a cancelled one whose work had begun. */
const usedOn = (db: Db, day: string) => db<UsedRow[]>`
  SELECT game, market, sum(wanted)::int AS total FROM harness.local_desk_orders
   WHERE night_day = ${day}::date AND (state <> 'cancelled' OR started_at IS NOT NULL) GROUP BY game, market`;

interface OrderRow {
  id: string; name: string; game: OrderableGame; market: string; wanted: number; difficulty: string; topic: string; state: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  night_day: string; editor_id: string; editor_name: string; built_count: number; created_at: Date; finished_at: Date | null; working: boolean; refused: Record<string, number> | null;
}
const ordersWhere = (db: Db, where: ReturnType<Db>) => db<OrderRow[]>`
  SELECT o.id, o.name, o.game, o.market, o.wanted, o.difficulty, o.topic, o.state, o.night_day::text AS night_day, o.editor_id, o.editor_name, o.built_count, o.created_at, o.finished_at,
         EXISTS (SELECT 1 FROM harness.local_desk_jobs j WHERE j.order_id = o.id AND j.status = 'running' AND j.run_id IS NOT NULL AND j.lease_until > now()) AS working,
         (SELECT jsonb_object_agg(why, n) FROM (SELECT refused_why AS why, count(*)::int AS n FROM harness.local_desk_questions q WHERE q.order_id = o.id AND q.state = 'refused' AND q.refused_why <> 'cancelled' GROUP BY 1) r) AS refused
    FROM harness.local_desk_orders o WHERE ${where} ORDER BY o.created_at DESC LIMIT 40`;

const shownOrder = (r: OrderRow, actor: Actor) => ({
  id: r.id, name: r.name, game: r.game, gameName: GAME_META[r.game].name, gameNameKa: GAME_META[r.game].nameKa, market: r.market,
  wanted: r.wanted, difficulty: r.difficulty, topic: r.topic, state: r.state,
  /** What is really going on: work counts only while a run is under way, "done" only with what came. */
  stage: orderStage(r), ready: r.built_count, refused: r.refused ?? {},
  canCancel: (r.state === 'queued' || r.state === 'running') && (actor.isAdmin || r.editor_id === actor.id),
  nightDay: r.night_day, by: r.editor_name, createdAt: r.created_at.toISOString(), finishedAt: r.finished_at?.toISOString() ?? null,
});

interface NewOrder { game: OrderableGame; market: string; count: number; difficulty: string; topic: string; requestKey: string | null; ideaId: string | null }
/** The order, its first round and the job for it, or none of them. The caller holds the order lock. */
async function place(db: Db, o: NewOrder, actor: Actor): Promise<string> {
  const day = georgiaDay();
  const used = await usedOn(db, day);
  const over = checkNightlyOrderCap({
    wanted: o.count, usedTotalTonight: used.reduce((n, r) => n + r.total, 0),
    usedForGameCountryTonight: used.find((r) => r.game === o.game && r.market === o.market)?.total ?? 0,
  });
  if (over) throw new ValidationError(over);
  const name = `${COUNTRY_META[o.market]!.name} · ${o.count} ${GAME_META[o.game].unit}`;
  const [row] = await db<Array<{ id: string }>>`
    INSERT INTO harness.local_desk_orders (name, game, market, wanted, difficulty, topic, night_day, editor_id, editor_name, request_key, idea_id)
    VALUES (${name}, ${o.game}, ${o.market}, ${o.count}, ${o.difficulty}, ${o.topic.slice(0, 500)}, ${day}::date, ${actor.id}::uuid, ${actor.name}, ${o.requestKey}, ${o.ideaId})
    RETURNING id`;
  await db`SELECT harness.local_desk_next_round(${row!.id}::uuid, ${o.count})`;
  return row!.id;
}

function assertCountry(market: string): void {
  if (!Object.hasOwn(COUNTRY_META, market)) throw new ValidationError(`No local content for ${market}.`);
}
async function assertMaker(game: string): Promise<OrderableGame> {
  if (!Object.hasOwn(DESK_MAKERS, game)) throw new ValidationError(`${GAME_META[game as OrderableGame]?.name ?? game} cannot be ordered yet: nothing makes it.`);
  if (!(await makersRunning()).includes(game as OrderableGame)) throw new ConflictError('The helper is not running now, so nothing would be made. Try again later.');
  return game as OrderableGame;
}
const locked = <T>(work: (db: Db) => Promise<T>) => withStatementTimeout(async (tx) => {
  const db = tx as unknown as Db;
  await db`SELECT pg_advisory_xact_lock(hashtext(${ORDER_LOCK}))`;
  return work(db);
}, WRITE_MS);

async function orderOf(id: string, actor: Actor) {
  const [row] = await ordersWhere(sql, sql`o.id = ${id}::uuid`);
  return shownOrder(row!, actor);
}

export const deskOrders = {
  /** All the desk page shows of ideas and orders. */
  async read(actor: Actor) {
    const day = georgiaDay();
    const [open, makers, orders, used, ideas] = await Promise.all([
      ordersOn(), makersRunning(), ordersWhere(sql, sql`o.created_at > now() - interval '14 days'`), usedOn(sql, day),
      sql<Array<{ id: string; country: string; day: string; plan: unknown }>>`
        SELECT id, country, day::text AS day, plan FROM harness.local_desk_ideas WHERE status = 'new' ORDER BY created_at DESC, id LIMIT ${IDEAS_ON_PAGE}`,
    ]);
    const total = used.reduce((n, r) => n + r.total, 0);
    return {
      canOrder: open, makers: open ? makers : [],
      ideas: open ? ideas.flatMap((i) => { const plan = deskIdeaPlanSchema.safeParse(i.plan); return plan.success ? [{ id: i.id, day: i.day, ...plan.data }] : []; }) : [],
      orders: orders.map((r) => shownOrder(r, actor)),
      nightlyCap: {
        nightDay: day, maxTotal: MAX_ITEMS_PER_NIGHT, usedTotal: total, remainingTotal: Math.max(0, MAX_ITEMS_PER_NIGHT - total),
        maxPerGameCountry: MAX_ITEMS_PER_GAME_COUNTRY_NIGHT, usedByGameCountry: Object.fromEntries(used.map((r) => [`${r.game}:${r.market}`, r.total])),
      },
    };
  },

  /** The same press twice (its key) is one order. */
  async create(body: LocalDeskCreateOrderBody, actor: Actor) {
    await assertOpen();
    assertCountry(body.market);
    const game = await assertMaker(body.game);
    const id = await locked(async (db) => {
      const [had] = await db<Array<{ id: string }>>`SELECT id FROM harness.local_desk_orders WHERE editor_id = ${actor.id}::uuid AND request_key = ${body.requestKey}::uuid`;
      return had?.id ?? place(db, { game, market: body.market, count: body.count, difficulty: body.difficulty, topic: body.topic, requestKey: body.requestKey, ideaId: null }, actor);
    });
    return orderOf(id, actor);
  },

  async cancel(orderId: string, actor: Actor) {
    const market = await locked(async (db) => {
      const [order] = await db<Array<{ market: string; editor_id: string }>>`SELECT market, editor_id FROM harness.local_desk_orders WHERE id = ${orderId}::uuid`;
      if (!order) throw new NotFoundError('Order not found.');
      if (!actor.isAdmin && order.editor_id !== actor.id) throw new AuthorizationError('You can only cancel your own orders.');
      const [{ state }] = await db<Array<{ state: string }>>`SELECT harness.local_desk_cancel(${orderId}::uuid) AS state`;
      if (state !== 'cancelled') throw new ConflictError('This order is finished already.');
      return order.market;
    });
    return { id: orderId, state: 'cancelled' as const, market };
  },

  /** A person's click makes the idea an order; a second click, or somebody else's, finds the same order. */
  async confirmIdea(ideaId: string, change: LocalDeskConfirmIdeaBody, actor: Actor) {
    await assertOpen();
    const id = await locked(async (db) => {
      const [idea] = await db<Array<{ status: string; plan: unknown; order_id: string | null }>>`SELECT status, plan, order_id FROM harness.local_desk_ideas WHERE id = ${ideaId}::uuid FOR UPDATE`;
      if (!idea) throw new NotFoundError('Idea not found.');
      if (idea.status === 'ordered' && idea.order_id) return idea.order_id;
      if (idea.status !== 'new') throw new ConflictError('This idea is no longer open.');
      const plan = deskIdeaPlanSchema.parse(idea.plan);
      assertCountry(plan.country);
      const game = await assertMaker(plan.game);
      const order = await place(db, {
        game, market: plan.country, count: change.count ?? plan.count, difficulty: change.difficulty ?? plan.difficulty,
        topic: change.wish ? `${plan.topic}\nThe editor's wish: ${change.wish}` : plan.topic, requestKey: null, ideaId,
      }, actor);
      await db`UPDATE harness.local_desk_ideas SET status = 'ordered', order_id = ${order}::uuid, editor_id = ${actor.id}::uuid, editor_name = ${actor.name}, decided_at = now() WHERE id = ${ideaId}::uuid`;
      return order;
    });
    return { ideaId, status: 'ordered' as const, order: await orderOf(id, actor) };
  },

  async declineIdea(ideaId: string, body: LocalDeskDeclineIdeaBody, actor: Actor) {
    const status = await locked(async (db) => {
      const [idea] = await db<Array<{ status: string }>>`SELECT status FROM harness.local_desk_ideas WHERE id = ${ideaId}::uuid FOR UPDATE`;
      if (!idea) throw new NotFoundError('Idea not found.');
      // The reason may come after the no.
      if (idea.status === 'new' || idea.status === 'declined') {
        await db`UPDATE harness.local_desk_ideas SET status = 'declined', decline_reason = coalesce(${body.reason ?? null}, decline_reason), editor_id = ${actor.id}::uuid, editor_name = ${actor.name}, decided_at = now() WHERE id = ${ideaId}::uuid`;
        return 'declined' as const;
      }
      throw new ConflictError('This idea is no longer open.');
    });
    return { ideaId, status };
  },
};
