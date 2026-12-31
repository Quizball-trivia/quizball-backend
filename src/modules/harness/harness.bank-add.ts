import { sql } from '../../db/index.js';
import { contentHash, englishHash, heldElsewhere, loadable, ZONE_PUBLISH_LOCK } from '../room/content-checks.js';
import { rankedBankSql } from '../room/room.repo.js';
import { askedBefore, type BankRow, ENOUGH, fromBank, judgements, letsIn, numbersBefore, poolIdOf, writtenFault } from './harness.content-care.js';

// Questions that are already judged good and already checked, put into Kick Off in bulk (scripts/kickoff-bank-add.ts):
// four-option ones the bank has, and number questions written outside. The daily check takes a few a day; this is for a
// load of hundreds. The same tests decide: the quality judge calls this very wording good, two checkers of different
// makers agree with it as it reads now in every language, no show or league holds it, and no live question asks the same.

type Db = typeof sql;
type Check = { item_id: string; checker: string; content_hash: string; verdict: string; review_run: string | null; checked_at: Date };
const GAME = 'zone_match';
export const BANK_ADD_ACTOR = 'bank add';
/** Names one load in the change log, so it can be taken back whole. */
export const BANK_ADD_RUN = /^[0-9]{8}-[a-z0-9-]{1,40}$/;
const reasonOfRun = (run: string, from: 'the bank' | 'a file' = 'the bank') => `Judged good and checked before, loaded from ${from} in run ${run}`;

/** Why a question judged good stays out, counted. */
export type LeftOut = 'notAllowed' | 'notJudgedGood' | 'cannotBeAsked' | 'rewordedSince' | 'notChecked' | 'heldElsewhere' | 'asksTheSame' | 'categoryFull';
export interface CategoryAdd { category: string; before: number; added: number; left: Partial<Record<LeftOut, number>> }

const words = (v: unknown) => String((v as { en?: unknown } | null | undefined)?.en ?? '');

interface Ready { itemId: string; categoryId: string; difficulty: string; fingerprint: string; payload: Record<string, unknown> }
type Asked = Array<{ en: string; value?: unknown }>;
const plain = (done: ReadonlyMap<string, CategoryAdd>): CategoryAdd[] =>
  [...done.values()].sort((a, b) => a.before - b.before || a.category.localeCompare(b.category));
const leave = (at: CategoryAdd, why: LeftOut) => { at.left[why] = (at.left[why] ?? 0) + 1; };

/** Every Kick Off publisher's locks, in every publisher's order: the shows, the Weekend League, then publishing. */
async function takeLocks(tx: Db): Promise<void> {
  await tx`SELECT pg_advisory_xact_lock(hashtext('harness_show_pack_build'))`;
  await tx`SELECT pg_advisory_xact_lock(hashtext('wl_content_allocation'))`;
  await tx`SELECT pg_advisory_xact_lock(hashtext(${ZONE_PUBLISH_LOCK}))`;
}

async function checksOf(tx: Db, itemIds: readonly string[]): Promise<Map<string, Check[]>> {
  const checks = new Map<string, Check[]>();
  for (const c of await tx<Check[]>`SELECT item_id, checker, content_hash, verdict, review_run, checked_at FROM content_checks WHERE game = ${GAME} AND item_id = ANY(${itemIds as string[]}::text[])`) {
    checks.set(c.item_id, [...(checks.get(c.item_id) ?? []), c]);
  }
  return checks;
}

/** Puts in, in the order given, those nobody holds and nothing live asks already, at most `max` to a category; the rest are counted. */
async function putIn(tx: Db, ready: readonly Ready[], done: ReadonlyMap<string, CategoryAdd>, { tag, max, reason, live }: { tag: 'mcq' | 'stat'; max: number; reason: string; live: Asked }): Promise<void> {
  const taken = await heldElsewhere(tx as never, ready.map((c) => ({ item_id: c.itemId, prompt: c.payload.prompt })));
  // The same words anywhere in Kick Off, whatever the category: the database would store the second copy switched off.
  // A number question somebody switched off does not come back under another id either.
  const keyed = ready.length ? await tx<Array<{ item_id: string; key: string; live: boolean }>>`
    -- Every key is worked out once: once for each pair took minutes for a load of hundreds, with the locks held.
    WITH pool AS MATERIALIZED (SELECT zone_prompt_key(payload->'prompt'->>'en') AS key, enabled, payload->>'value' AS value FROM room_pool WHERE game = ${GAME}),
    fresh AS MATERIALIZED (SELECT f.item_id, zone_prompt_key(f.en) AS key, f.value FROM unnest(${ready.map((c) => c.itemId)}::text[], ${ready.map((c) => words(c.payload.prompt))}::text[], ${ready.map((c) => (tag === 'stat' ? String(c.payload.value) : null))}::text[]) AS f(item_id, en, value))
    SELECT n.item_id, n.key, EXISTS (SELECT 1 FROM pool o WHERE o.key = n.key AND (o.enabled OR o.value = n.value)) AS live FROM fresh n` : [];
  const keyOf = new Map(keyed.map((k) => [k.item_id, k.key]));
  const said = new Set(keyed.filter((k) => k.live).map((k) => k.key));
  // Asked anywhere in Kick Off, whatever the category: a match mixes several, so a player would meet it twice.
  const asked = tag === 'mcq' ? askedBefore(live) : numbersBefore(live);
  const put: Ready[] = [];
  for (const c of ready) {
    const at = done.get(c.categoryId)!;
    const en = words(c.payload.prompt);
    if (taken.has(c.itemId)) leave(at, 'heldElsewhere');
    else if (said.has(keyOf.get(c.itemId)!) || asked.has({ en, value: c.payload.value })) leave(at, 'asksTheSame');
    else if (at.before + at.added >= ENOUGH || at.added >= max) leave(at, 'categoryFull');
    else { put.push(c); at.added += 1; asked.add({ en, value: c.payload.value }); said.add(keyOf.get(c.itemId)!); }
  }

  await tx`SELECT set_config('quizball.content_actor', ${BANK_ADD_ACTOR}, true), set_config('quizball.content_reason', ${reason}, true)`;
  for (let i = 0; i < put.length; i += 200) {
    const part = put.slice(i, i + 200);
    const added = await tx<Array<{ enabled: boolean }>>`
      INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, enabled, tags)
      SELECT ${GAME}, x.item_id, x.difficulty, x.fingerprint, x.payload, true, ARRAY[${tag}]::text[]
        FROM jsonb_to_recordset(${tx.json(part.map((c) => ({ item_id: c.itemId, difficulty: c.difficulty, fingerprint: c.fingerprint, payload: c.payload })) as never)}::jsonb)
          AS x(item_id text, difficulty text, fingerprint text, payload jsonb)
      RETURNING enabled`;
    // Tested above under the same lock, so the database has no reason to refuse one: if it did, nothing is kept.
    if (added.length !== part.length || added.some((r) => !r.enabled)) throw new Error('A question was stored switched off; nothing was added');
  }
}

/**
 * Adds every such question inside the caller's transaction, at most `max` to a category. The long texts are read first,
 * without a lock; then come the locks every publisher waits for, and only after them the bank rows are held, those nobody
 * wrote to since they were read (the other way round this and a correction could wait for each other).
 * `notThere`: judged good, in a category Kick Off does not have.
 */
export async function addFromBank(tx: Db, { run, max = ENOUGH }: { run: string; max?: number }): Promise<{ categories: CategoryAdd[]; notThere: number }> {
  if (!BANK_ADD_RUN.test(run)) throw new Error('A run is named like 20261224-first');
  const good = new Map((await tx<Array<{ item_id: string; agreed: number }>>`
    SELECT q.item_id, (SELECT count(*)::int FROM content_checks c WHERE c.game = q.game AND c.item_id = q.item_id AND c.verdict = 'ok') AS agreed
      FROM content_quality q WHERE q.game = ${GAME} AND q.verdict = 'good'
       AND NOT EXISTS (SELECT 1 FROM room_pool p WHERE p.game = q.game AND p.item_id = q.item_id)`).map((r) => [r.item_id, r.agreed]));
  const waiting = (good.size ? await tx<Array<{ id: string; category_id: string }>>`
    SELECT id::text AS id, category_id::text AS category_id FROM questions WHERE type = 'mcq_single' AND status = 'published'` : []).filter((q) => good.has(poolIdOf(q.id)));
  // One nobody agreed with stays out whatever it says (loadable), so its text is not read.
  const agreed = waiting.filter((q) => good.get(poolIdOf(q.id))! > 0);
  // (`at`: who wrote the two rows last.)
  const texts = agreed.length ? await tx<Array<BankRow & { at: string }>>`
    SELECT q.id, q.category_id, q.difficulty, q.prompt, qp.payload, q.xmin::text || ' ' || qp.xmin::text AS at FROM questions q JOIN question_payloads qp ON qp.question_id = q.id
     WHERE q.id = ANY(${agreed.map((q) => q.id)}::uuid[]) AND ${rankedBankSql(true).open} ORDER BY q.id` : [];

  await takeLocks(tx);
  // Held until they are in the pool: an edit of one waits, then is a new version. One edited since it was read is left for the next load.
  const same = new Map((texts.length ? await tx<Array<{ id: string; at: string }>>`
    SELECT q.id, q.xmin::text || ' ' || qp.xmin::text AS at FROM questions q JOIN question_payloads qp ON qp.question_id = q.id
     WHERE q.id = ANY(${texts.map((r) => r.id)}::uuid[]) AND ${rankedBankSql(true).open} ORDER BY q.id FOR SHARE OF q, qp` : []).map((r) => [r.id, r.at]));
  const read = texts.filter((r) => same.get(r.id) === r.at);
  const pool = new Map((await tx<Array<{ id: string; category: Record<string, unknown>; prompts: string[] }>>`
    SELECT payload->'category'->>'id' AS id, (array_agg(payload->'category' ORDER BY item_id))[1] AS category, array_agg(payload->'prompt'->>'en') AS prompts FROM room_pool
     WHERE game = ${GAME} AND enabled AND tags @> ARRAY['mcq']::text[] AND payload->'category'->>'id' ~ '^[0-9a-f-]{36}$' GROUP BY 1`).map((c) => [c.id, c]));
  const ours = waiting.filter((q) => pool.has(q.category_id));
  const rows = read.filter((r) => pool.has(r.category_id));
  const itemIds = rows.map((r) => poolIdOf(r.id));
  // Loaded by somebody else while the texts were read.
  const already = new Set((await tx<Array<{ item_id: string }>>`SELECT item_id FROM room_pool WHERE game = ${GAME} AND item_id = ANY(${itemIds}::text[])`).map((r) => r.item_id));
  const judged = await judgements(tx, itemIds);
  const checks = await checksOf(tx, itemIds);

  const done = new Map<string, CategoryAdd>();
  for (const q of ours) if (!done.has(q.category_id)) done.set(q.category_id, { category: words(pool.get(q.category_id)!.category.name) || q.category_id, before: pool.get(q.category_id)!.prompts.length, added: 0, left: {} });
  const out = (categoryId: string, why: LeftOut) => leave(done.get(categoryId)!, why);
  const allowed = new Set(rows.map((r) => r.id));
  for (const q of ours) if (!good.get(poolIdOf(q.id))) out(q.category_id, 'notChecked'); else if (!allowed.has(q.id)) out(q.category_id, 'notAllowed');
  const ready: Ready[] = [];
  for (const row of rows) {
    const c = fromBank(row, pool.get(row.category_id)!.category);
    const itemId = poolIdOf(row.id);
    if (already.has(itemId)) continue;
    if (!c) out(row.category_id, 'cannotBeAsked');
    else if (!letsIn(englishHash(c.payload), judged.get(itemId), [])) out(row.category_id, 'rewordedSince');
    else if (!loadable(checks.get(itemId) ?? [], contentHash(c.payload), 'mcq')) out(row.category_id, 'notChecked');
    else ready.push({ ...c, itemId, categoryId: row.category_id });
  }

  await putIn(tx, ready, done, { tag: 'mcq', max, reason: reasonOfRun(run), live: [...pool.values()].flatMap((c) => c.prompts.map((en) => ({ en }))) });
  return { categories: plain(done), notThere: waiting.length - ours.length };
}

/** A number question written outside, as Kick Off stores it. */
export interface WrittenNumber { item_id: string; difficulty: 'easy' | 'medium' | 'hard'; fingerprint: string; payload: Record<string, unknown> }

/**
 * Adds number questions written outside, inside the caller's transaction, in the order given. One the pool has already,
 * live or switched off, is passed over. `notThere`: in a category Kick Off does not have.
 */
export async function addNumbers(tx: Db, { run, items, max = ENOUGH }: { run: string; items: readonly WrittenNumber[]; max?: number }): Promise<{ categories: CategoryAdd[]; notThere: number; hadAlready: number }> {
  if (!BANK_ADD_RUN.test(run)) throw new Error('A run is named like 20261224-first');
  await takeLocks(tx);
  // Its four-option questions are read too: one that asks the same shows the number among its options.
  const pool = new Map((await tx<Array<{ id: string; name: { en?: string }; numbers: number; asked: Asked }>>`
    SELECT payload->'category'->>'id' AS id, (array_agg(payload->'category'->'name') FILTER (WHERE tags @> ARRAY['mcq']::text[]))[1] AS name,
           count(*) FILTER (WHERE tags @> ARRAY['stat']::text[])::int AS numbers,
           jsonb_agg(jsonb_build_object('en', payload->'prompt'->>'en', 'value', payload->'value')) AS asked
      FROM room_pool WHERE game = ${GAME} AND enabled GROUP BY 1 HAVING bool_or(tags @> ARRAY['mcq']::text[])`).map((c) => [c.id, c]));
  const ids = items.map((i) => i.item_id);
  const had = new Set((await tx<Array<{ item_id: string; fingerprint: string }>>`
    SELECT item_id, fingerprint FROM room_pool WHERE game = ${GAME} AND (item_id = ANY(${ids}::text[]) OR fingerprint = ANY(${items.map((i) => i.fingerprint)}::text[]))`).flatMap((r) => [r.item_id, r.fingerprint]));
  const fresh = items.filter((i) => !had.has(i.item_id) && !had.has(i.fingerprint));
  const judged = await judgements(tx, ids);
  const checks = await checksOf(tx, ids);
  const done = new Map<string, CategoryAdd>();
  const ready: Ready[] = [];
  let notThere = 0;
  for (const item of fresh) {
    const categoryId = String((item.payload.category as { id?: unknown } | undefined)?.id ?? '');
    const category = pool.get(categoryId);
    if (!category) { notThere += 1; continue; }
    if (!done.has(categoryId)) done.set(categoryId, { category: words(category.name) || categoryId, before: category.numbers, added: 0, left: {} });
    const at = done.get(categoryId)!;
    if (item.payload.id !== item.item_id || writtenFault('stat', item.payload)) leave(at, 'cannotBeAsked');
    else if (judged.get(item.item_id)?.verdict !== 'good') leave(at, 'notJudgedGood');
    else if (!letsIn(englishHash(item.payload), judged.get(item.item_id), [])) leave(at, 'rewordedSince');
    else if (!loadable(checks.get(item.item_id) ?? [], contentHash(item.payload), 'stat')) leave(at, 'notChecked');
    else ready.push({ itemId: item.item_id, categoryId, difficulty: item.difficulty, fingerprint: item.fingerprint, payload: item.payload });
  }
  await putIn(tx, ready, done, { tag: 'stat', max, reason: reasonOfRun(run, 'a file'), live: [...pool.values()].flatMap((c) => c.asked) });
  return { categories: plain(done), notThere, hadAlready: items.length - fresh.length };
}

/**
 * Switches off what a run put in and is still on, but for what a person has looked at in HQ since and kept. For good: a
 * question that is in the pool switched off is not added again by a later run or by the daily check, only by hand in HQ.
 */
export async function takeBack(tx: Db, run: string): Promise<number> {
  await tx`SELECT pg_advisory_xact_lock(hashtext(${ZONE_PUBLISH_LOCK}))`;
  await tx`SELECT set_config('quizball.content_actor', ${BANK_ADD_ACTOR}, true), set_config('quizball.content_reason', ${`Run ${run} taken back`}, true)`;
  return (await tx`
    UPDATE room_pool p SET enabled = false, updated_at = now()
     WHERE p.game = ${GAME} AND p.enabled AND p.item_id IN (
       SELECT item_id FROM content_changes WHERE game = ${GAME} AND action = 'added' AND actor = ${BANK_ADD_ACTOR} AND reason = ANY(${[reasonOfRun(run), reasonOfRun(run, 'a file')]}::text[]))
       AND NOT EXISTS (SELECT 1 FROM content_checks c WHERE c.game = p.game AND c.item_id = p.item_id AND c.checker = 'person' AND c.verdict = 'ok')`).count;
}
