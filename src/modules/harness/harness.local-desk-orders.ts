import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../../core/errors.js';
import { sql, withStatementTimeout } from '../../db/index.js';
import { boundedAll } from '../hq/hq.concurrency.js';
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

/** Whether this person may see and place orders: the policy `local_desk.orders_on` says "admins" or "editors". Unset is off. */
export async function mayOrder(actor: Pick<Actor, 'isAdmin'>, db: Db = sql): Promise<boolean> {
  const [row] = await db<Array<{ who: string }>>`SELECT harness.local_desk_orders_for() AS who`;
  return row?.who === 'editors' || (row?.who === 'admins' && actor.isAdmin);
}
async function assertOpen(actor: Actor): Promise<void> {
  if (!(await mayOrder(actor))) throw new ConflictError('Orders and ideas are not open yet.');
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
  id: string; name: string; game: OrderableGame; market: string; wanted: number; difficulty: string; topic: string; note: string; state: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  night_day: string; editor_id: string; editor_name: string; built_count: number; ended_by: 'fault' | 'waited' | null; created_at: Date; finished_at: Date | null; working: boolean; refused: Record<string, number> | null;
  waits: string | null;
}
const ordersWhere = (db: Db, where: ReturnType<Db>) => db<OrderRow[]>`
  SELECT o.id, o.name, o.game, o.market, o.wanted, o.difficulty, o.topic, o.note, o.state, o.night_day::text AS night_day, o.editor_id, o.editor_name, o.built_count, o.ended_by, o.created_at, o.finished_at,
         (SELECT j.error FROM harness.local_desk_jobs j WHERE j.order_id = o.id AND j.status = 'queued' AND j.error IS NOT NULL ORDER BY j.created_at LIMIT 1) AS waits,
         EXISTS (SELECT 1 FROM harness.local_desk_jobs j WHERE j.order_id = o.id AND j.status = 'running' AND j.run_id IS NOT NULL AND j.lease_until > now()) AS working,
         (SELECT jsonb_object_agg(why, n) FROM (SELECT refused_why AS why, count(*)::int AS n FROM harness.local_desk_questions q WHERE q.order_id = o.id AND q.state = 'refused' AND q.refused_why <> 'cancelled' GROUP BY 1) r) AS refused
    FROM harness.local_desk_orders o WHERE ${where} ORDER BY o.created_at DESC LIMIT 40`;

/** Why nothing is being done for an order now, from what the worker wrote down. Its words stay in HQ's books. */
const waitsFor = (error: string | null): 'account' | 'login' | null => (error?.startsWith('no proof of a subscription') ? 'login' : error?.startsWith('waiting for an account') ? 'account' : null);

const shownOrder = (r: OrderRow, actor: Actor) => ({
  id: r.id, name: r.name, game: r.game, gameName: GAME_META[r.game].name, gameNameKa: GAME_META[r.game].nameKa, market: r.market,
  wanted: r.wanted, difficulty: r.difficulty, topic: r.topic, note: r.note, state: r.state,
  /** What is really going on: work counts only while a run is under way, "done" only with what came. */
  stage: orderStage(r), ready: r.built_count, refused: r.refused ?? {}, endedBy: r.ended_by, waitsFor: r.state === 'queued' || r.state === 'running' ? waitsFor(r.waits) : null,
  canCancel: (r.state === 'queued' || r.state === 'running') && (actor.isAdmin || r.editor_id === actor.id),
  nightDay: r.night_day, by: r.editor_name, createdAt: r.created_at.toISOString(), finishedAt: r.finished_at?.toISOString() ?? null,
});

/** The night's limit. The caller holds the order lock. */
async function assertRoom(db: Db, market: string, count: number): Promise<void> {
  const used = await usedOn(db, georgiaDay());
  const over = checkNightlyOrderCap({
    wanted: count, usedTotalTonight: used.reduce((n, r) => n + r.total, 0), usedForGameCountryTonight: used.find((r) => r.game === 'moneyDrop' && r.market === market)?.total ?? 0,
  });
  if (over) throw new ValidationError(over);
}
async function place(db: Db, actor: Actor, order: Record<string, unknown>): Promise<string> {
  try {
    return (await db<Array<{ id: string }>>`SELECT harness.local_desk_place(${actor.id}::uuid, ${actor.name}, ${db.json(order as never)}) AS id`)[0]!.id;
  } catch (error) {
    if ((error as { code?: string }).code === 'P0002') throw new ConflictError((error as Error).message);
    throw error;
  }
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
    // Shut for this person: not a word of the orders of others either.
    if (!(await mayOrder(actor))) {
      return { canOrder: false, makers: [], ideas: [], orders: [], nightlyCap: { nightDay: day, maxTotal: MAX_ITEMS_PER_NIGHT, usedTotal: 0, remainingTotal: 0, maxPerGameCountry: MAX_ITEMS_PER_GAME_COUNTRY_NIGHT, usedByGameCountry: {} } };
    }
    // One after the other: the page reads something else beside it (HQ_DB_CONCURRENCY).
    const [makers, orders, used, ideas] = await boundedAll([
      () => makersRunning(), () => ordersWhere(sql, sql`o.created_at > now() - interval '14 days'`), () => usedOn(sql, day),
      () => sql<Array<{ id: string; country: string; day: string; plan: unknown }>>`
        SELECT id, country, day::text AS day, plan FROM harness.local_desk_ideas WHERE status = 'new' ORDER BY created_at DESC, id LIMIT ${IDEAS_ON_PAGE}`,
    ], 1);
    const total = used.reduce((n, r) => n + r.total, 0);
    return {
      // Whose presses these are: the page keeps an unanswered one in the browser, which somebody else may use next.
      editorId: actor.id, canOrder: true, makers,
      ideas: ideas.flatMap((i) => { const plan = deskIdeaPlanSchema.safeParse(i.plan); return plan.success ? [{ id: i.id, day: i.day, ...plan.data }] : []; }),
      orders: orders.map((r) => shownOrder(r, actor)),
      nightlyCap: {
        nightDay: day, maxTotal: MAX_ITEMS_PER_NIGHT, usedTotal: total, remainingTotal: Math.max(0, MAX_ITEMS_PER_NIGHT - total),
        maxPerGameCountry: MAX_ITEMS_PER_GAME_COUNTRY_NIGHT, usedByGameCountry: Object.fromEntries(used.map((r) => [`${r.game}:${r.market}`, r.total])),
      },
    };
  },

  /** The same press twice (its key) is one order. */
  async create(body: LocalDeskCreateOrderBody, actor: Actor) {
    await assertOpen(actor);
    assertCountry(body.market);
    // Asked before the lock, and of weight only for a new order: one that is there already is there, whoever is away now.
    const nobody = await assertMaker(body.game).then(() => null, (error: unknown) => error);
    const id = await locked(async (db) => {
      const [had] = await db<Array<{ id: string }>>`SELECT id FROM harness.local_desk_orders WHERE editor_id = ${actor.id}::uuid AND request_key = ${body.requestKey}::uuid`;
      if (had) return had.id;
      if (nobody) throw nobody;
      await assertRoom(db, body.market, body.count);
      return place(db, actor, { market: body.market, count: body.count, difficulty: body.difficulty, topic: body.topic, note: body.note, key: body.requestKey });
    });
    return orderOf(id, actor);
  },

  /** What is known of a press whose answer has not come. Changes nothing: with neither an order nor `givenUp` it may still be on its way. */
  async press(requestKey: string, actor: Actor) {
    await assertOpen(actor);
    const [known] = await sql<Array<{ order_id: string | null; given_up: boolean }>>`SELECT order_id, given_up FROM harness.local_desk_press(${actor.id}::uuid, ${requestKey}::uuid)`;
    return { order: known!.order_id ? await orderOf(known!.order_id, actor) : null, givenUp: known!.given_up };
  },

  /** Only when a person says so: the press can place no order any more, however late it arrives. Its order, if it had become one. */
  async giveUpPress(requestKey: string, actor: Actor) {
    await assertOpen(actor);
    const id = await locked(async (db) => (await db<Array<{ id: string | null }>>`SELECT harness.local_desk_give_up_press(${actor.id}::uuid, ${requestKey}::uuid) AS id`)[0]!.id);
    return { order: id ? await orderOf(id, actor) : null, givenUp: id === null };
  },

  async cancel(orderId: string, actor: Actor) {
    await assertOpen(actor);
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
    await assertOpen(actor);
    const id = await locked(async (db) => {
      const [idea] = await db<Array<{ status: string; plan: unknown }>>`SELECT status, plan FROM harness.local_desk_ideas WHERE id = ${ideaId}::uuid FOR UPDATE`;
      if (!idea) throw new NotFoundError('Idea not found.');
      if (idea.status === 'new') {
        const plan = deskIdeaPlanSchema.parse(idea.plan);
        assertCountry(plan.country);
        await assertMaker(plan.game);
        await assertRoom(db, plan.country, change.count ?? plan.count);
      } else if (idea.status !== 'ordered') throw new ConflictError('This idea is no longer open.');
      return place(db, actor, { idea: ideaId, ...change });
    });
    return { ideaId, status: 'ordered' as const, order: await orderOf(id, actor) };
  },

  /** The reason may come after the no. Only whoever said no, or an admin, changes it. */
  async declineIdea(ideaId: string, body: LocalDeskDeclineIdeaBody, actor: Actor) {
    await assertOpen(actor);
    await locked(async (db) => {
      const [idea] = await db<Array<{ status: string; editor_id: string | null }>>`SELECT status, editor_id FROM harness.local_desk_ideas WHERE id = ${ideaId}::uuid FOR UPDATE`;
      if (!idea) throw new NotFoundError('Idea not found.');
      if (idea.status === 'new') {
        await db`UPDATE harness.local_desk_ideas SET status = 'declined', decline_reason = ${body.reason ?? null}, editor_id = ${actor.id}::uuid, editor_name = ${actor.name}, decided_at = now() WHERE id = ${ideaId}::uuid`;
        return;
      }
      if (idea.status !== 'declined') throw new ConflictError('This idea is no longer open.');
      if (idea.editor_id !== actor.id && !actor.isAdmin) throw new AuthorizationError('Somebody else declined this idea.');
      // Who declined it stays who declined it.
      if (body.reason) await db`UPDATE harness.local_desk_ideas SET decline_reason = ${body.reason} WHERE id = ${ideaId}::uuid`;
    });
    return { ideaId, status: 'declined' as const };
  },
};
