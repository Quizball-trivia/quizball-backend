import { ConflictError, AuthorizationError, NotFoundError } from '../../core/errors.js';
import { sql, withStatementTimeout } from '../../db/index.js';
import { ZONE_PUBLISH_LOCK } from '../room/content-checks.js';
import { ZONE_PICKABLE_MIN, ZONE_PICKABLE_STATS_MIN, zoneCategoryCatalog } from '../room/games/zone-match/zone-match.categories.js';
import { ROOM_LOCALES } from '../room/room.types.js';
import { checkReady } from './harness.content-care.js';
import { writerRunsHere } from './harness.content-writer.js';
import { cancelBriefs } from './harness.repo.js';
import { LOCAL_CATEGORY, type TopicPlan } from './harness.local-desk.pure.js';

// Kick Off topics of one country (harness.local_topics, a list prepared by hand): suggested as ideas of the Local page, filled after a
// yes, opened when full. The four-option questions come from the ordinary line, which fills whatever classic.kick_off.next names; the
// number questions were made before and go to the daily check like those of every other writer.

type Db = typeof sql;
interface Actor { id: string; name: string; isAdmin: boolean }
type State = 'ready' | 'filling' | 'open' | 'stopped' | 'short';
interface TopicRow {
  id: string; country: string; slug: string; new_category: string | null; category_id: string | null; names: Record<string, string>; why: { en: string; ka: string }; direction: string; image_url: string | null;
  state: State; editor_id: string | null; editor_name: string | null; started_at: Date | null; opened_at: Date | null; stopped_at: Date | null;
}
const NEXT = 'classic.kick_off.next';
/** Taken by every step: two servers neither open a topic twice nor hand in its numbers twice. The Local page's order lock comes before it. */
const LOCK = 'local-topics'; // scripts/local-topics-load.lib.ts takes it too
const WRITER = 'country topics';
/** An idea nobody decided on is not repeated before this. */
const REST = '7 days';
const WRITE_MS = 10_000;
/** What a topic needs before players can choose it: the same as every category. */
const NEEDS = { questions: ZONE_PICKABLE_MIN, numbers: ZONE_PICKABLE_STATS_MIN };

const numberOf = async (db: Db, key: string, fallback: number): Promise<number> => {
  const [row] = await db<Array<{ value: unknown }>>`SELECT value FROM harness.policies WHERE key = ${key}`;
  return typeof row?.value === 'number' && row.value >= 0 ? Math.floor(row.value) : fallback;
};
/** Read inside the step it decides, and held to its end: a switch-off waits for that step, or the step reads it as off. */
async function isOnNow(db: Db): Promise<boolean> {
  await db`SELECT 1 FROM harness.policies WHERE key IN ('local_desk.ideas.topics', 'local_desk.ideas.by_country') ORDER BY key FOR SHARE`;
  return (await db<Array<{ on: boolean }>>`SELECT harness.local_topics_on() AS on`)[0]!.on;
}

interface Stock { questions: number; numbers: number; /** Number questions it opens with: as many as wanted, or all it can get. */ goal: number; /** All it could still have. */ most: number }
/** What each topic has in Kick Off now, open or not. */
async function stockOf(db: Db, topics: readonly TopicRow[]): Promise<Map<string, Stock>> {
  if (!topics.length) return new Map();
  const want = Math.max(NEEDS.numbers, await numberOf(db, 'local_topics.numbers', 20));
  const rows = await db<Array<{ id: string; questions: number; numbers: number; coming: number }>>`
    WITH pool AS (
      SELECT payload->'category'->>'id' AS category, (count(*) FILTER (WHERE tags @> ARRAY['mcq']::text[]))::int AS questions, (count(*) FILTER (WHERE tags @> ARRAY['stat']::text[]))::int AS numbers
        FROM room_pool WHERE game = 'zone_match' AND enabled AND payload->'category'->>'id' = ANY(${topics.map((t) => t.category_id!)}::text[]) GROUP BY 1)
    SELECT t.id, coalesce(p.questions, 0) AS questions, coalesce(p.numbers, 0) AS numbers,
           (SELECT count(*)::int FROM harness.local_topic_numbers n WHERE n.topic_id = t.id AND (n.request_id IS NULL
              OR EXISTS (SELECT 1 FROM harness.content_write_items w WHERE w.request_id = n.request_id AND w.status IN ('waiting', 'asked') AND zone_prompt_key(w.payload->'prompt'->>'en') = n.key))) AS coming
      FROM harness.local_topics t LEFT JOIN pool p ON p.category = t.category_id::text WHERE t.id = ANY(${topics.map((t) => t.id)}::uuid[])`;
  return new Map(rows.map((r) => [r.id, { questions: r.questions, numbers: r.numbers, goal: Math.max(NEEDS.numbers, Math.min(want, r.numbers + r.coming)), most: r.numbers + r.coming }]));
}

/** `add` false: takes it off. The list belongs to HQ, which may have put others on it. */
async function onTheLine(db: Db, slug: string, add: boolean): Promise<void> {
  await db`INSERT INTO harness.policies (key, value) VALUES (${NEXT}, '[]') ON CONFLICT (key) DO NOTHING`;
  await db`UPDATE harness.policies SET updated_at = now(), value = (SELECT coalesce(jsonb_agg(s ORDER BY n), '[]') FROM jsonb_array_elements(CASE WHEN jsonb_typeof(value) = 'array' THEN value ELSE '[]' END) WITH ORDINALITY AS x (s, n) WHERE s <> to_jsonb(${slug}::text))
             || CASE WHEN ${add} THEN jsonb_build_array(${slug}::text) ELSE '[]' END WHERE key = ${NEXT}`;
}
const note = (db: Db, level: 'info' | 'warn', message: string) => db`INSERT INTO harness.events (type, level, message) VALUES ('local_topics', ${level}, ${message.slice(0, 1000)})`;

const isFull = (has: Stock): boolean => has.questions >= NEEDS.questions && has.numbers >= has.goal;
/** Opens what is full. */
async function openFull(db: Db, filling: readonly TopicRow[]): Promise<TopicRow[]> {
  const near = await stockOf(db, filling);
  if (!filling.some((t) => isFull(near.get(t.id)!))) return [];
  // Counted once more under the lock of everybody who switches a Kick Off question on or off: what is counted is still there when it opens.
  await db`SELECT pg_advisory_xact_lock(hashtext(${ZONE_PUBLISH_LOCK}))`;
  const stock = await stockOf(db, filling);
  const opened: TopicRow[] = [];
  for (const t of filling) {
    const has = stock.get(t.id)!;
    if (!isFull(has)) continue;
    // In this order: the database lets nobody switch the category of a topic on that is not open.
    await db`UPDATE harness.local_topics SET state = 'open', opened_at = now() WHERE id = ${t.id}`;
    await db`UPDATE categories SET is_active = true, updated_at = now() WHERE id = ${t.category_id}`;
    await onTheLine(db, t.slug, false);
    await note(db, 'info', `Kick Off: ${t.names.en} is open for players in ${t.country}, with ${has.questions} questions and ${has.numbers} number questions`);
    opened.push(t);
  }
  return opened;
}

/** What was handed in and given up before any checker saw it (nobody checked for days) says nothing against the question: it may go again. */
async function handBackUnseen(db: Db, filling: readonly TopicRow[]): Promise<void> {
  if (!filling.length) return;
  await db`
    WITH unseen AS (
      DELETE FROM harness.content_write_items w USING harness.content_write_requests r, harness.local_topic_numbers n
       WHERE r.id = w.request_id AND r.requested_by = ${WRITER} AND r.status = 'failed' AND w.status = 'turned_down' AND w.note IN ('Not checked in time', 'Its request was closed')
         AND n.topic_id = ANY(${filling.map((t) => t.id)}::uuid[]) AND n.request_id = w.request_id AND n.key = zone_prompt_key(w.payload->'prompt'->>'en')
      RETURNING n.topic_id, n.place)
    UPDATE harness.local_topic_numbers n SET request_id = NULL FROM unseen u WHERE u.topic_id = n.topic_id AND u.place = n.place`;
}

/** One that can never have number questions enough makes room for another. */
async function giveUpShort(db: Db, filling: readonly TopicRow[]): Promise<TopicRow[]> {
  const stock = await stockOf(db, filling);
  const short = filling.filter((t) => stock.get(t.id)!.most < NEEDS.numbers);
  for (const t of short) {
    await endLine(db, t, 'short');
    await note(db, 'warn', `Kick Off: ${t.names.en} for players in ${t.country} will not open. Only ${stock.get(t.id)!.most} of its number questions passed or are left, and it needs ${NEEDS.numbers}`);
  }
  return short;
}

/**
 * Nothing more is made for a topic: off the line's list, what waits is taken back, and what is written but not in the bank yet is turned
 * down with its waiting jobs. What somebody writes at this moment is left to finish; `sweepEnded` takes it afterwards.
 */
async function endLine(db: Db, t: TopicRow, state: 'stopped' | 'short'): Promise<void> {
  await db`UPDATE harness.local_topics SET state = ${state}, stopped_at = now() WHERE id = ${t.id}`;
  await onTheLine(db, t.slug, false);
  await takeBack(db, t.category_id!);
}
async function takeBack(db: Db, category: string): Promise<void> {
  // Jobs, then briefs, then items: the same order as the worker's finish path.
  await db`SELECT j.id FROM harness.jobs j WHERE j.status IN ('queued', 'running') AND (j.brief_id IN (SELECT id FROM harness.briefs WHERE category_id = ${category} AND status = 'open')
             OR j.item_id IN (SELECT id FROM harness.items WHERE category_id = ${category} AND stage = ANY(${ON_THE_WAY}::text[]))) ORDER BY j.id FOR UPDATE`;
  await cancelBriefs(db, db`category_id = ${category}`, WRITER, { notWriting: true });
  await db`SELECT (SELECT count(*) FROM harness.transition(i.id, i.stage, i.version, 'rejected', '{"last_issues": [{"field": "topic", "problem": "Its Kick Off topic was stopped"}]}'::jsonb))
             FROM (SELECT id, stage, version FROM harness.items WHERE category_id = ${category} AND stage = ANY(${ON_THE_WAY}::text[])
               AND NOT EXISTS (SELECT 1 FROM harness.jobs j WHERE j.item_id = items.id AND j.status = 'running') ORDER BY id) i`;
  // What a round asks about right now is decided by that round, and stays unseen like the rest.
  await db`UPDATE harness.content_write_requests SET status = 'cancelled', updated_at = now(), finished_at = now(), note = 'Its topic was stopped'
            WHERE category_id = ${category} AND status IN ('waiting', 'writing', 'checking')`;
}
const ON_THE_WAY = ['draft', 'validated', 'verified', 'localized', 'approved'];
/** What was being written when a topic was stopped, and has come in since. */
async function sweepEnded(db: Db): Promise<void> {
  const late = await db<Array<{ category_id: string }>>`
    SELECT t.category_id FROM harness.local_topics t WHERE t.state IN ('stopped', 'short') AND (
         EXISTS (SELECT 1 FROM harness.briefs b WHERE b.category_id = t.category_id AND b.status = 'open')
      OR EXISTS (SELECT 1 FROM harness.content_write_requests r WHERE r.category_id = t.category_id::text AND r.status IN ('waiting', 'writing', 'checking'))
      OR EXISTS (SELECT 1 FROM harness.items i WHERE i.category_id = t.category_id AND i.stage = ANY(${ON_THE_WAY}::text[])))`;
  for (const { category_id: id } of late) await takeBack(db, id);
}

/** Hands the next number questions of each topic to the daily check, as many as it still lacks. */
async function orderNumbers(db: Db, filling: readonly TopicRow[]): Promise<void> {
  // Nobody would check them now, and what waits too long is given up.
  if (!writerRunsHere() || !(await checkReady(db as never)).ready) return;
  const [{ today }] = await db<[{ today: number }]>`SELECT coalesce(sum(wanted), 0)::int AS today FROM harness.content_write_requests WHERE requested_by = ${WRITER} AND requested_at > now() - interval '2 days'
    AND (requested_at AT TIME ZONE 'Asia/Tbilisi')::date = (now() AT TIME ZONE 'Asia/Tbilisi')::date`;
  let left = await numberOf(db, 'local_topics.numbers_per_day', 40) - today;
  const stock = await stockOf(db, filling);
  for (const t of filling) {
    // One request at a time: what it brought says how many are still wanted.
    const [busy] = await db`SELECT 1 FROM harness.content_write_requests WHERE game = 'zone_match' AND kind = 'stat' AND category_id = ${t.category_id} AND status IN ('waiting', 'writing', 'checking')`;
    const has = stock.get(t.id)!;
    const wanted = Math.min(left, has.goal - has.numbers);
    // The checkers are told the category by its four-option questions, so the first of those comes first.
    if (busy || wanted <= 0 || has.questions === 0) continue;
    const items = await db<Array<{ place: number; item: unknown }>>`SELECT place, item FROM harness.local_topic_numbers WHERE topic_id = ${t.id} AND request_id IS NULL ORDER BY place LIMIT ${wanted}`;
    if (!items.length) continue;
    // As every writer hands in (harness.content_write_submit): what Kick Off asks already, in any wording, is left out there.
    const [{ id, claim }] = await db<[{ id: string; claim: string }]>`
      INSERT INTO harness.content_write_requests (game, category_id, kind, wanted, status, claim, requested_by, note)
      VALUES ('zone_match', ${t.category_id}, 'stat', ${items.length}, 'writing', gen_random_uuid(), ${WRITER}, 'Made before from our football facts') RETURNING id, claim`;
    await db`SELECT harness.content_write_submit(${id}::uuid, ${claim}::uuid, 'Football facts', ${db.json(items.map((i) => i.item) as never)}::jsonb)`;
    await db`UPDATE harness.local_topic_numbers n SET request_id = ${id}::uuid,
               left_out = CASE WHEN NOT EXISTS (SELECT 1 FROM harness.content_write_items w WHERE w.request_id = ${id}::uuid AND zone_prompt_key(w.payload->'prompt'->>'en') = n.key) THEN 'Kick Off asks this already' END
              WHERE topic_id = ${t.id} AND place = ANY(${items.map((i) => i.place)}::int[])`;
    left -= items.length;
  }
}

/**
 * Whether the solo games of a country, or a daily challenge, have category `c` for themselves. (Public questions of a category that a solo game
 * shows as well are no reason: nothing of them changes.)
 */
const ofSoloGames = (db: Db) => db`(c.slug LIKE ${`${LOCAL_CATEGORY}%`}
  OR EXISTS (SELECT 1 FROM questions q WHERE q.category_id = c.id AND q.visibility = 'local')
  OR EXISTS (SELECT 1 FROM harness.briefs b WHERE b.category_id = c.id AND b.local_game IS NOT NULL)
  OR EXISTS (SELECT 1 FROM daily_challenge_configs d WHERE d.settings->'categoryIds' ? c.id::text))`;

/** One idea a country, for a topic that a yes could really fill: picture, names in every language, and number questions enough. */
async function suggest(db: Db): Promise<void> {
  const ready = await db<Array<TopicRow & { numbers: number }>>`
    SELECT DISTINCT ON (t.country) t.*, n.numbers FROM harness.local_topics t
      JOIN LATERAL (SELECT count(*)::int AS numbers FROM harness.local_topic_numbers x WHERE x.topic_id = t.id AND x.request_id IS NULL) n ON n.numbers >= ${NEEDS.numbers}
      LEFT JOIN categories c ON c.slug = t.slug
     WHERE t.state = 'ready' AND t.image_url IS NOT NULL AND t.names ?& ${[...ROOM_LOCALES]}::text[]
       -- A new one has no category yet; an old one has it, switched off and not in Kick Off.
       AND CASE WHEN t.new_category IS NULL THEN c.id IS NOT NULL AND NOT c.is_active AND NOT c.campaign_only AND (c.market IS NULL OR c.market = t.country) AND NOT ${ofSoloGames(db)} ELSE c.id IS NULL END
       AND EXISTS (SELECT 1 FROM markets m WHERE m.code = t.country)
       AND NOT EXISTS (SELECT 1 FROM harness.local_topics o WHERE o.country = t.country AND o.state = 'filling')
       AND NOT EXISTS (SELECT 1 FROM harness.local_desk_ideas i WHERE i.kind = 'topic' AND i.country = t.country AND i.status = 'new')
       -- A no is a no; one that nobody decided on may come again.
       AND NOT EXISTS (SELECT 1 FROM harness.local_desk_ideas i WHERE i.kind = 'topic' AND i.plan ->> 'topicId' = t.id::text AND (i.status = 'declined' OR i.created_at > now() - ${REST}::interval))
     ORDER BY t.country, t.created_at, t.slug`;
  for (const t of ready) {
    const plan: TopicPlan = { kind: 'topic', country: t.country, topicId: t.id, back: t.new_category === null, title: { en: t.names.en!, ka: t.names.ka! }, why: t.why, imageUrl: t.image_url!, needs: NEEDS };
    await db`INSERT INTO harness.local_desk_ideas (status, day, country, prompt, plan, kind) VALUES ('new', (now() AT TIME ZONE 'Asia/Tbilisi')::date, ${t.country}, ${`Kick Off: ${t.names.en}`}, ${db.json(plan as never)}, 'topic')`;
  }
}

/** A yes: its category is made, or made the country's own, and the line fills it. The caller holds the order lock and the idea's row. */
export async function placeTopic(db: Db, actor: Actor, ideaId: string, plan: TopicPlan): Promise<void> {
  await db`SELECT pg_advisory_xact_lock(hashtext(${LOCK}))`;
  if (!(await isOnNow(db))) throw new ConflictError('Kick Off topics are switched off.');
  const [t] = await db<TopicRow[]>`SELECT * FROM harness.local_topics WHERE id = ${plan.topicId}::uuid FOR UPDATE`;
  if (!t || t.state !== 'ready' || t.country !== plan.country) throw new ConflictError('This topic is no longer free.');
  const busy = await db<Array<{ country: string }>>`SELECT country FROM harness.local_topics WHERE state = 'filling'`;
  if (busy.some((b) => b.country === t.country)) throw new ConflictError('Another topic of this country is being filled. This one can come after it.');
  if (busy.length >= await numberOf(db, 'local_topics.at_once', 2)) throw new ConflictError('Other topics are being filled now. Try again when one of them is open.');
  // First, and as a statement of its own: a hidden question on its way in or out of the category (country_topic_question) is there, or waits.
  await db`SELECT 1 FROM categories WHERE slug = ${t.slug} FOR UPDATE`;
  const [category] = t.new_category
    ? await db<Array<{ id: string }>>`
        INSERT INTO categories (id, slug, name, image_url, is_active, market, market_only) VALUES (${t.new_category}::uuid, ${t.slug}, ${db.json(t.names)}, ${t.image_url}, false, ${t.country}, true) ON CONFLICT DO NOTHING RETURNING id`
    // Closed, and nothing of it in Kick Off: nobody loses anything.
    : await db<Array<{ id: string }>>`
        UPDATE categories c SET name = c.name || ${db.json(t.names)}, image_url = ${t.image_url}, market = ${t.country}, market_only = true, updated_at = now()
         WHERE c.slug = ${t.slug} AND NOT c.is_active AND NOT c.campaign_only AND (c.market IS NULL OR c.market = ${t.country})
           AND NOT ${ofSoloGames(db)}
           AND NOT EXISTS (SELECT 1 FROM room_pool p WHERE p.game = 'zone_match' AND p.enabled AND p.payload->'category'->>'id' = c.id::text) RETURNING id`;
  if (!category) throw new ConflictError('This category was changed meanwhile. Ask somebody of the team.');
  if (t.direction) await db`INSERT INTO harness.steering (category_id, direction, updated_by) VALUES (${category.id}, ${t.direction}, ${actor.name}) ON CONFLICT (category_id) DO NOTHING`;
  await onTheLine(db, t.slug, true);
  await db`UPDATE harness.local_topics SET state = 'filling', category_id = ${category.id}, idea_id = ${ideaId}::uuid, editor_id = ${actor.id}::uuid, editor_name = ${actor.name}, started_at = now() WHERE id = ${t.id}`;
  await db`UPDATE harness.local_desk_ideas SET status = 'ordered', editor_id = ${actor.id}::uuid, editor_name = ${actor.name}, decided_at = now() WHERE id = ${ideaId}::uuid`;
  await note(db, 'info', `${actor.name} said yes to the Kick Off topic ${t.names.en} for players in ${t.country}`);
}

/** Topics somebody said yes to, with how far they are. */
export async function topicsFor(actor: Actor, ideaId: string | null = null, db: Db = sql) {
  const rows = await db<TopicRow[]>`SELECT * FROM harness.local_topics WHERE ${ideaId ? db`idea_id = ${ideaId}::uuid` : db`state = 'filling' OR (state IN ('open', 'stopped', 'short') AND coalesce(stopped_at, opened_at) > now() - interval '14 days')`} ORDER BY state <> 'filling', started_at DESC`;
  const stock = await stockOf(db, rows);
  return rows.map((t) => {
    const has = stock.get(t.id)!;
    return {
      id: t.id, country: t.country, title: { en: t.names.en!, ka: t.names.ka ?? t.names.en! }, state: t.state as Exclude<State, 'ready'>, by: t.editor_name!, needs: { ...NEEDS, numbers: has.goal }, questions: has.questions, numbers: has.numbers,
      canStop: t.state === 'filling' && (actor.isAdmin || t.editor_id === actor.id),
    };
  });
}

/** It does not open, and nothing new is begun for it (`endLine`). What is made stays, unseen. The caller holds the order lock. */
export async function stopTopic(db: Db, topicId: string, actor: Actor): Promise<string> {
  await db`SELECT pg_advisory_xact_lock(hashtext(${LOCK}))`;
  const [t] = await db<TopicRow[]>`SELECT * FROM harness.local_topics WHERE id = ${topicId}::uuid FOR UPDATE`;
  if (!t || t.state === 'ready') throw new NotFoundError('Topic not found.');
  if (!actor.isAdmin && t.editor_id !== actor.id) throw new AuthorizationError('You can only stop your own topics.');
  if (t.state === 'stopped' || t.state === 'short') return t.country;
  if (t.state === 'open') throw new ConflictError('This topic is open already. Ask somebody of the team to close it.');
  await endLine(db, t, 'stopped');
  await note(db, 'info', `${actor.name} stopped the Kick Off topic ${t.names.en}`);
  return t.country;
}

export const localTopics = {
  /** The loop's step: opens what is full, orders numbers, suggests. Does nothing while switched off, nor before its tables are there. */
  async runDue(): Promise<void> {
    const [there] = await sql<Array<{ ok: boolean }>>`SELECT to_regclass('harness.local_topics') IS NOT NULL AS ok`;
    if (!there?.ok) return;
    const [any] = await sql<Array<{ yes: boolean }>>`SELECT harness.local_topics_on() OR EXISTS (SELECT 1 FROM harness.local_topics WHERE state IN ('stopped', 'short')) AS yes`;
    if (!any!.yes) return;
    const opened = await withStatementTimeout(async (tx) => {
      const db = tx as unknown as Db;
      await db`SELECT pg_advisory_xact_lock(hashtext(${LOCK}))`;
      await sweepEnded(db);
      if (!(await isOnNow(db))) return [];
      const filling = await db<TopicRow[]>`SELECT * FROM harness.local_topics WHERE state = 'filling' ORDER BY started_at, id FOR UPDATE`;
      await handBackUnseen(db, filling);
      const done = await openFull(db, filling);
      const short = await giveUpShort(db, filling.filter((t) => !done.includes(t)));
      await orderNumbers(db, filling.filter((t) => !done.includes(t) && !short.includes(t)));
      await suggest(db);
      return done;
    }, WRITE_MS);
    if (opened.length) zoneCategoryCatalog.changed();
  },
};
