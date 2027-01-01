import { randomUUID } from 'node:crypto';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../../core/errors.js';
import { sql, withStatementTimeout } from '../../db/index.js';
import { boundedAll } from '../hq/hq.concurrency.js';
import {
  COUNTRY_META,
  DESK_MAKERS,
  GAME_META,
  LOCAL_CATEGORY,
  checkNightlyOrderCap,
  deskIdeaPlanSchema,
  nightLimits,
  orderStage,
  type CampaignPlan,
  type LocalDeskConfirmIdeaBody,
  type LocalDeskCreateOrderBody,
  type IdeasMissing,
  type LocalDeskDeclineIdeaBody,
  type NightLimits,
  type OrderableGame,
} from './harness.local-desk.pure.js';
import { placeTopic, stopTopic, topicsFor } from './harness.local-topics.js';
import { cancelBriefs, notWritten, placeBrief } from './harness.repo.js';
import { forPlayersIn, inSentence } from './harness.wishes.days.js';

// Local desk: the morning's ideas and the orders. An order, or an idea somebody said yes to, is an ordinary order of the
// question line (harness.briefs) with its country and its solo game; there is no second line and no second proof. The desk's
// own queue (migration 20261231280000) makes the ideas and nothing else.

type Db = typeof sql;
interface Actor { id: string; name: string; isAdmin: boolean }
const WRITE_MS = 10_000;
const ORDER_LOCK = 'local-desk-orders'; // scripts/local-topics-load.lib.ts takes it too
/** The worker says every few minutes what it can make. */
const MAKER_SEEN = '30 minutes';
const IDEAS_ON_PAGE = 8;

/** Georgian calendar day: the nightly limit counts by it. */
const georgiaDay = (now = new Date()) => new Date(now.getTime() + 4 * 3_600_000).toISOString().slice(0, 10);

/** The day of the daily games: a campaign's days begin and end with it, in the draw (harness.local_draw), for the stop and here. */
const gameDay = (now = new Date()) => now.toISOString().slice(0, 10);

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

const limitsNow = async (db: Db = sql): Promise<NightLimits> =>
  nightLimits(new Map((await db<Array<{ key: string; value: unknown }>>`SELECT key, value FROM harness.policies WHERE key IN ('local_desk.per_night', 'local_desk.per_country_night')`).map((r) => [r.key, r.value])));

/** `own`: without campaigns, which only the limit of the whole night is for: a campaign is days of questions for one country. */
interface UsedRow { game: string; market: string; total: number; own: number }
/** What the night has used: every order that is not cancelled, and a cancelled one whose work had begun. */
const usedOn = (db: Db, day: string) => db<UsedRow[]>`
  SELECT game, market, sum(wanted)::int AS total, coalesce(sum(wanted) FILTER (WHERE campaign_id IS NULL), 0)::int AS own FROM harness.local_desk_orders
   WHERE night_day = ${day}::date AND (state <> 'cancelled' OR started_at IS NOT NULL) GROUP BY game, market`;

interface OrderRow {
  id: string; name: string; game: OrderableGame; market: string; wanted: number; difficulty: string; topic: string; note: string; state: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  night_day: string; editor_id: string; editor_name: string; built_count: number; ended_by: 'fault' | 'waited' | null; created_at: Date; finished_at: Date | null; working: boolean; refused: Record<string, number> | null;
  waits: string | null;
  /** Of `wanted`, how many were taken back before anybody wrote them, and whether some still can be. */
  back: number; can_cancel: boolean;
  campaign_id: string | null; play_day: string | null;
}
/**
 * How far an order is follows from its briefs and the questions written for them (state 'line'); nothing of it is kept
 * twice. An order from before the ordinary line made them says it itself.
 */
const ordersWhere = async (db: Db, where: ReturnType<Db>, most = 40): Promise<OrderRow[]> => {
  const rows = await db<Array<Omit<OrderRow, 'state'> & { state: OrderRow['state'] | 'line'; briefs: number; off: number; moving: number; live: number; ended: Date | null; drafts: boolean }>>`
    SELECT o.id, o.name, o.game, o.market, o.wanted, o.difficulty, o.topic, o.note, o.state, o.night_day::text AS night_day, o.editor_id, o.editor_name, o.built_count, o.ended_by, o.created_at, o.finished_at, o.campaign_id, o.play_day::text AS play_day,
           l.briefs, l.off, l.back, l.moving, l.live, l.ended, l.drafts, l.can_cancel, w.waits, w.working, r.refused
      FROM harness.local_desk_orders o
      CROSS JOIN LATERAL (
        SELECT count(*)::int AS briefs, (count(*) FILTER (WHERE b.status = 'cancelled'))::int AS off, coalesce(sum(greatest(b.count - i.written, 0)) FILTER (WHERE b.status = 'cancelled'), 0)::int AS back, coalesce(bool_or(b.status = 'open' AND b.free), false) AS can_cancel, coalesce(bool_or(i.drafts), false) AS drafts, (count(*) FILTER (WHERE b.status = 'open') + coalesce(sum(i.moving), 0))::int AS moving, coalesce(sum(i.live), 0)::int AS live, max(greatest(b.updated_at, i.at)) AS ended
          FROM (SELECT briefs.*, ${notWritten} AS free FROM harness.briefs) b CROSS JOIN LATERAL (
            SELECT count(*) AS written, count(*) FILTER (WHERE stage IN ('live', 'resting', 'retired')) AS live, count(*) FILTER (WHERE stage NOT IN ('live', 'resting', 'rejected', 'retired')) AS moving, max(updated_at) AS at, bool_or(stage = 'approved' AND last_issues @> '[{"code": "release-is-draft"}]') AS drafts FROM harness.items WHERE brief_id = b.id) i
         WHERE b.order_id = o.id) l
      CROSS JOIN LATERAL (
        SELECT (array_agg(j.error ORDER BY j.created_at) FILTER (WHERE j.status = 'queued' AND j.error IS NOT NULL))[1] AS waits, coalesce(bool_or(j.status = 'running' AND j.lease_until > now()), false) AS working
          FROM (SELECT j.id, j.status, j.error, j.created_at, j.lease_until FROM harness.briefs b JOIN harness.jobs j ON j.brief_id = b.id WHERE b.order_id = o.id AND j.status IN ('queued', 'running')
                UNION SELECT j.id, j.status, j.error, j.created_at, j.lease_until FROM harness.briefs b JOIN harness.items i ON i.brief_id = b.id JOIN harness.jobs j ON j.item_id = i.id WHERE b.order_id = o.id AND j.status IN ('queued', 'running')) j) w
      CROSS JOIN LATERAL (
        SELECT jsonb_object_agg(why, n) AS refused FROM (
          SELECT CASE WHEN i.last_issues @> '[{"code": "same-fact"}]' OR i.last_issues @> '[{"code": "duplicate"}]' THEN 'repeat'
                      WHEN v.kind = 'fact' THEN 'fact' WHEN v.kind = 'locale' THEN 'language' ELSE 'dull' END AS why, count(*)::int AS n
            FROM harness.briefs b JOIN harness.items i ON i.brief_id = b.id AND i.stage = 'rejected'
            LEFT JOIN LATERAL (SELECT kind FROM harness.verdicts WHERE item_id = i.id AND decision <> 'pass' ORDER BY created_at DESC LIMIT 1) v ON true
           WHERE b.order_id = o.id GROUP BY 1) x) r
     WHERE ${where} ORDER BY o.created_at DESC LIMIT ${most}`;
  return rows.map(({ briefs, off, moving, live, ended, drafts, state, ...o }) => {
    // One that was taken back whole says 'cancelled' in its row, for the night's count, and is told from its briefs all the same.
    if (state !== 'line' && briefs === 0) return { ...o, state: state as OrderRow['state'], back: 0, can_cancel: state === 'queued' || state === 'running' };
    // Taken back, here or on the page of all orders, before anything of it was written.
    const now = off === briefs && moving === 0 && live === 0 ? 'cancelled' : moving > 0 ? 'running' : live > 0 ? 'done' : 'failed';
    return { ...o, state: now, waits: drafts ? DRAFTS : o.waits, built_count: Math.min(live, o.wanted), finished_at: now === 'running' ? null : ended };
  });
};

/** Questions are released as drafts now, and a local one waits for that to end (harness.publish_item says so on its item). */
const DRAFTS = 'released as drafts';
/** Why nothing is being done for an order now, from what the worker wrote down. Its words stay in HQ's books. */
const waitsFor = (error: string | null): 'account' | 'login' | 'drafts' | null => (error === DRAFTS ? 'drafts' : error?.startsWith('no proof of a subscription') ? 'login' : error?.startsWith('waiting for an account') ? 'account' : null);

const shownOrder = (r: OrderRow, actor: Actor) => ({
  id: r.id, name: r.name, game: r.game, gameName: GAME_META[r.game].name, gameNameKa: GAME_META[r.game].nameKa, market: r.market,
  wanted: r.wanted, difficulty: r.difficulty, topic: r.topic, note: r.note, state: r.state,
  /** What is really going on: work counts only while a run is under way, "done" only with what came. */
  stage: orderStage({ ...r, wanted: r.state === 'cancelled' ? r.wanted : r.wanted - r.back }), ready: r.built_count, takenBack: r.back, refused: r.refused ?? {}, endedBy: r.ended_by, waitsFor: r.state === 'queued' || r.state === 'running' ? waitsFor(r.waits) : null,
  canCancel: r.can_cancel && (actor.isAdmin || r.editor_id === actor.id),
  nightDay: r.night_day, by: r.editor_name, createdAt: r.created_at.toISOString(), finishedAt: r.finished_at?.toISOString() ?? null,
});

/** The night's limit. The caller holds the order lock. */
async function assertRoom(db: Db, night: string, market: string, count: number, campaign = false): Promise<void> {
  const [used, limits] = [await usedOn(db, night), await limitsNow(db)];
  const over = checkNightlyOrderCap({
    wanted: count, usedTotalTonight: used.reduce((n, r) => n + r.total, 0), usedForGameCountryTonight: used.find((r) => r.game === 'moneyDrop' && r.market === market)?.own ?? 0, limits: campaign ? { ...limits, perCountry: Infinity } : limits,
  });
  if (over) throw new ValidationError(over);
}
interface NewOrder { market: string; count: number; difficulty: string; topic?: string; note?: string; requestKey?: string; ideaId?: string; campaign?: { id: string; day: string } }
/** Pure: how hard the briefs of an order are. "Mixed" is easy and medium here: a hard one comes to a player every third day at most. */
export const deskLevels = (count: number, difficulty: string): Array<[level: string, count: number]> =>
  difficulty === 'mixed' ? ([['easy', Math.ceil(count / 2)], ['medium', Math.floor(count / 2)]] as Array<[string, number]>).filter(([, n]) => n > 0) : [[difficulty, count]];

/**
 * An order becomes ordinary briefs of its country, and the ordinary line does the rest: plan, write, check, translate, look
 * for repeats, publish. What this keeps of its own is who pressed and what they said. The caller holds the order lock and has
 * looked at the night's limit and at who is asking. `night`: taken once for all that one press does, so it never counts for two.
 */
async function place(db: Db, night: string, actor: Actor, o: NewOrder): Promise<string> {
  if (o.requestKey) {
    const [gone] = await db`SELECT 1 FROM harness.local_desk_void_presses WHERE editor_id = ${actor.id}::uuid AND request_key = ${o.requestKey}::uuid`;
    if (gone) throw new ConflictError('This press was given up already.');
  }
  const [category] = await db<Array<{ id: string }>>`SELECT id FROM public.categories WHERE slug = ${`${LOCAL_CATEGORY}${o.market}`} AND market = ${o.market} AND market_only`;
  if (!category) throw new ConflictError('This country has no place for its questions yet.');
  const country = COUNTRY_META[o.market]!.name;
  const topic = (o.topic ?? '').trim();
  const note = (o.note ?? '').trim();
  const [{ id }] = await db<[{ id: string }]>`
    INSERT INTO harness.local_desk_orders (name, game, market, wanted, difficulty, topic, note, state, night_day, editor_id, editor_name, request_key, idea_id, campaign_id, play_day)
    VALUES (${`${o.market} · ${o.count}`}, 'moneyDrop', ${o.market}, ${o.count}, ${o.difficulty}, ${topic}, ${note}, 'line', ${night}::date, ${actor.id}::uuid, ${actor.name}, ${o.requestKey ?? null}, ${o.ideaId ?? null}, ${o.campaign?.id ?? null}, ${o.campaign?.day ?? null}::date) RETURNING id`;
  const about = forPlayersIn(country, `${topic || `football of ${inSentence(country)}, whatever fans there love to remember`}${note ? `. The editor adds: ${note}` : ''}`);
  for (const [difficulty, count] of deskLevels(o.count, o.difficulty)) {
    await placeBrief(db, { categoryId: category.id, difficulty, count, topic: about, deadline: null, by: actor.name, market: o.market, forGame: 'daily-challenges', localGame: 'moneyDrop', orderId: id });
  }
  if (o.ideaId) await db`UPDATE harness.local_desk_ideas SET status = 'ordered', order_id = ${id}, editor_id = ${actor.id}::uuid, editor_name = ${actor.name}, decided_at = now() WHERE id = ${o.ideaId}::uuid`;
  return id;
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

/** Takes back what is not being written yet; the caller holds the order lock. False: there was nothing left to take back. */
async function takeBack(db: Db, orderId: string, by: string): Promise<boolean> {
  // Jobs, then briefs: the same order as the worker's finish path. What is written, or being written now, ends its checks and
  // comes; the rest of the order is taken back, and the order goes on saying how far it is.
  const jobs = await db<Array<{ begun: Date | null }>>`SELECT j.started_at AS begun FROM harness.jobs j JOIN harness.briefs b ON b.id = j.brief_id WHERE b.order_id = ${orderId}::uuid ORDER BY j.id FOR UPDATE OF j`;
  if ((await cancelBriefs(db, db`order_id = ${orderId}::uuid`, by, { notWriting: true })) === 0) return false;
  // What has begun has cost something: it counts for the night, cancelled or not.
  const begun = jobs.flatMap((j) => (j.begun ? [j.begun.getTime()] : [])).sort((a, b) => a - b)[0];
  await db`UPDATE harness.local_desk_orders SET cancelled_at = now(), started_at = ${begun ? new Date(begun) : null},
            state = CASE WHEN EXISTS (SELECT 1 FROM harness.briefs b WHERE b.order_id = local_desk_orders.id AND b.status <> 'cancelled') THEN state ELSE 'cancelled' END WHERE id = ${orderId}::uuid`;
  return true;
}

interface CampaignRow { id: string; idea_id: string; country: string; title: CampaignPlan['title']; event: CampaignPlan['event']; starts: string; ends: string; editor_id: string; editor_name: string; stopped_at: Date | null }
/** Campaigns with their days: each day is an order, and how far the campaign is follows from them. */
async function campaignsWhere(db: Db, where: ReturnType<Db>, actor: Actor, most: number | null = null) {
  const rows = await db<CampaignRow[]>`SELECT k.id, k.idea_id, k.country, k.title, k.event, k.starts::text AS starts, k.ends::text AS ends, k.editor_id, k.editor_name, k.stopped_at FROM harness.local_campaigns k WHERE ${where} ORDER BY k.starts, k.created_at LIMIT ${most}`;
  if (rows.length === 0) return [];
  const orders = await ordersWhere(db, db`o.campaign_id = ANY(${db.array(rows.map((k) => k.id))}::uuid[])`, rows.length * 20);
  return rows.map((k) => {
    const days = orders.filter((o) => o.campaign_id === k.id).sort((a, b) => a.play_day!.localeCompare(b.play_day!) || a.game.localeCompare(b.game)).map((o) => {
      const { stage, wanted, ready, waitsFor: waits } = shownOrder(o, actor);
      return { day: o.play_day!, game: o.game, topic: o.topic, wanted, ready, stage, waitsFor: waits };
    });
    return {
      id: k.id, country: k.country, title: k.title, event: k.event, starts: k.starts, ends: k.ends, by: k.editor_name, stopped: k.stopped_at !== null,
      canStop: k.stopped_at === null && k.ends >= gameDay() && (actor.isAdmin || k.editor_id === actor.id), days,
    };
  });
}

/** A yes to a campaign: one order for each of its days and games. The caller holds the order lock. */
async function placeCampaign(db: Db, night: string, actor: Actor, ideaId: string, plan: CampaignPlan, note: string | undefined): Promise<void> {
  if (plan.starts <= gameDay()) throw new ConflictError('This campaign would begin too soon: its questions could not be ready.');
  await assertRoom(db, night, plan.country, plan.days.reduce((n, d) => n + d.count, 0), true);
  const [{ id }] = await db<[{ id: string }]>`
    INSERT INTO harness.local_campaigns (idea_id, country, title, event, starts, ends, editor_id, editor_name)
    VALUES (${ideaId}::uuid, ${plan.country}, ${db.json(plan.title)}, ${db.json(plan.event)}, ${plan.starts}::date, ${plan.ends}::date, ${actor.id}::uuid, ${actor.name}) RETURNING id`;
  for (const d of plan.days) await place(db, night, actor, { market: plan.country, count: d.count, difficulty: d.difficulty, topic: d.topic, note, requestKey: randomUUID(), campaign: { id, day: d.day } });
  await db`UPDATE harness.local_desk_ideas SET status = 'ordered', editor_id = ${actor.id}::uuid, editor_name = ${actor.name}, decided_at = now() WHERE id = ${ideaId}::uuid`;
}

async function orderOf(id: string, actor: Actor) {
  const [row] = await ordersWhere(sql, sql`o.id = ${id}::uuid`);
  return shownOrder(row!, actor);
}

/**
 * The countries whose ideas should have come this morning and did not, from noon on. A morning no worker asked about has not begun:
 * then it begins here, and what is missing is seen.
 */
export const ideasMissing = async (db: Db = sql): Promise<IdeasMissing[]> => {
  await db`SELECT harness.local_ideas_begin()`;
  return [...await db<IdeasMissing[]>`SELECT country, why FROM harness.local_ideas_missing()`];
};

export const deskOrders = {
  /** All the desk page shows of ideas and orders. */
  async read(actor: Actor) {
    const day = georgiaDay();
    // Shut for this person: not a word of the orders of others either.
    if (!(await mayOrder(actor))) {
      return { canOrder: false, makers: [], ideas: [], ideasMissing: [], orders: [], campaigns: [], topics: (await topicsFor(actor)).filter((t) => t.canStop), nightlyCap: { nightDay: day, maxTotal: 0, usedTotal: 0, remainingTotal: 0, maxPerGameCountry: 0, usedByGameCountry: {} } };
    }
    // One after the other: the page reads something else beside it (HQ_DB_CONCURRENCY).
    const [makers, orders, used, ideas, limits, missing, campaigns, topics] = await boundedAll([
      () => makersRunning(), () => ordersWhere(sql, sql`o.created_at > now() - interval '14 days' AND o.campaign_id IS NULL`), () => usedOn(sql, day),
      () => sql<Array<{ id: string; country: string; day: string; plan: unknown }>>`
        -- The best of every country, then their second ones: never a page of one country.
        SELECT id, country, day::text AS day, plan FROM harness.local_desk_ideas WHERE status = 'new' AND CASE kind WHEN 'campaign' THEN harness.local_campaigns_on() WHEN 'topic' THEN harness.local_topics_on() ELSE true END
         ORDER BY place, (country IN (SELECT jsonb_array_elements_text(value) FROM harness.policies WHERE key = 'local_desk.ideas.every_day' AND jsonb_typeof(value) = 'array')) DESC, created_at DESC, id LIMIT ${IDEAS_ON_PAGE}`,
      () => limitsNow(),
      () => sql<IdeasMissing[]>`SELECT country, why FROM harness.local_ideas_missing()`,
      async () => {
        // Whoever may stop one sees it: all that run or are to come, and behind them the last that are over.
        const over = sql`(k.stopped_at IS NOT NULL OR k.ends < ${gameDay()}::date)`;
        return [...await campaignsWhere(sql, sql`NOT ${over}`, actor), ...await campaignsWhere(sql, sql`${over} AND k.ends >= ${gameDay()}::date - 7`, actor, 10)];
      },
      () => topicsFor(actor),
    ], 1);
    const total = used.reduce((n, r) => n + r.total, 0);
    return {
      // Whose presses these are: the page keeps an unanswered one in the browser, which somebody else may use next.
      editorId: actor.id, canOrder: true, makers,
      ideas: ideas.flatMap((i) => { const plan = deskIdeaPlanSchema.safeParse(i.plan); return plan.success ? [{ id: i.id, day: i.day, ...plan.data }] : []; }),
      /** From noon on: whose ideas of this morning did not come, and why. */
      ideasMissing: [...missing],
      orders: orders.map((r) => shownOrder(r, actor)),
      campaigns,
      topics,
      nightlyCap: {
        nightDay: day, maxTotal: limits.total, usedTotal: total, remainingTotal: Math.max(0, limits.total - total),
        maxPerGameCountry: limits.perCountry, usedByGameCountry: Object.fromEntries(used.map((r) => [`${r.game}:${r.market}`, r.own])),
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
      const night = georgiaDay();
      await assertRoom(db, night, body.market, body.count);
      return place(db, night, actor, body);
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
      const [order] = await db<Array<{ market: string; editor_id: string; state: string }>>`SELECT market, editor_id, state FROM harness.local_desk_orders WHERE id = ${orderId}::uuid`;
      if (!order) throw new NotFoundError('Order not found.');
      if (!actor.isAdmin && order.editor_id !== actor.id) throw new AuthorizationError('You can only cancel your own orders.');
      if (order.state !== 'line') {
        const [{ state }] = await db<Array<{ state: string }>>`SELECT harness.local_desk_cancel(${orderId}::uuid) AS state`;
        if (state !== 'cancelled') throw new ConflictError('This order is finished already.');
        return order.market;
      }
      if (!(await takeBack(db, orderId, actor.name))) throw new ConflictError('Its questions are written already, or being written now.');
      return order.market;
    });
    return { id: orderId, state: (await orderOf(orderId, actor)).state, market };
  },

  /** Stops all of it at once: what is not being written yet is not made, and what is made already has no day any more, so it may come on any. */
  async stopCampaign(campaignId: string, actor: Actor) {
    await assertOpen(actor);
    const country = await locked(async (db) => {
      const [k] = await db<Array<{ country: string; editor_id: string; stopped: boolean }>>`SELECT country, editor_id, stopped_at IS NOT NULL AS stopped FROM harness.local_campaigns WHERE id = ${campaignId}::uuid FOR UPDATE`;
      if (!k) throw new NotFoundError('Campaign not found.');
      if (!actor.isAdmin && k.editor_id !== actor.id) throw new AuthorizationError('You can only stop your own campaigns.');
      if (k.stopped) return k.country;
      await db`UPDATE harness.local_campaigns SET stopped_at = now(), stopped_by = ${actor.name} WHERE id = ${campaignId}::uuid`;
      for (const { id } of await db<Array<{ id: string }>>`SELECT id FROM harness.local_desk_orders WHERE campaign_id = ${campaignId}::uuid ORDER BY id`) await takeBack(db, id, actor.name);
      return k.country;
    });
    return { market: country, campaign: (await campaignsWhere(sql, sql`k.id = ${campaignId}::uuid`, actor))[0]! };
  },

  /** Also while orders are off: a topic goes on being filled then, and somebody has to be able to end it. */
  async stopTopic(topicId: string, actor: Actor) {
    const market = await locked((db) => stopTopic(db, topicId, actor));
    return { market, topicId };
  },

  /** A person's click makes the idea an order, or a campaign its orders; a second click, or somebody else's, finds the same. */
  async confirmIdea(ideaId: string, change: LocalDeskConfirmIdeaBody, actor: Actor) {
    await assertOpen(actor);
    const { id, market } = await locked(async (db) => {
      const [idea] = await db<Array<{ status: string; plan: unknown; order_id: string | null }>>`SELECT status, plan, order_id FROM harness.local_desk_ideas WHERE id = ${ideaId}::uuid FOR UPDATE`;
      if (!idea) throw new NotFoundError('Idea not found.');
      const read = deskIdeaPlanSchema.safeParse(idea.plan);
      // The page does not show it either.
      if (!read.success) throw new ConflictError('This idea cannot be used.');
      const plan = read.data;
      const night = georgiaDay();
      if (idea.status === 'ordered' && (idea.order_id || plan.kind !== 'questions')) return { id: idea.order_id, market: plan.country };
      if (idea.status !== 'new') throw new ConflictError('This idea is no longer open.');
      if (plan.kind === 'campaign') {
        if (!(await db<Array<{ on: boolean }>>`SELECT harness.local_campaigns_on() AS on`)[0]!.on) throw new ConflictError('Campaigns are switched off.');
        assertCountry(plan.country);
        for (const game of new Set(plan.days.map((d) => d.game))) await assertMaker(game);
        await placeCampaign(db, night, actor, ideaId, plan, change.note);
        return { id: null, market: plan.country };
      }
      if (plan.kind === 'topic') {
        assertCountry(plan.country);
        await placeTopic(db, actor, ideaId, plan);
        return { id: null, market: plan.country };
      }
      const count = change.count ?? plan.count;
      assertCountry(plan.country);
      await assertMaker(plan.game);
      await assertRoom(db, night, plan.country, count);
      return { id: await place(db, night, actor, { market: plan.country, count, difficulty: change.difficulty ?? plan.difficulty, topic: plan.topic, note: change.note, ideaId }), market: plan.country };
    });
    return { ideaId, status: 'ordered' as const, market, order: id ? await orderOf(id, actor) : null, campaign: id ? null : (await campaignsWhere(sql, sql`k.idea_id = ${ideaId}::uuid`, actor))[0] ?? null, topic: id ? null : (await topicsFor(actor, ideaId))[0] ?? null };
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
