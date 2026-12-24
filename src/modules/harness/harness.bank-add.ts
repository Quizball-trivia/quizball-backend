import { sql } from '../../db/index.js';
import { contentHash, englishHash, heldElsewhere, loadable, ZONE_PUBLISH_LOCK } from '../room/content-checks.js';
import { rankedBankSql } from '../room/room.repo.js';
import { type BankRow, ENOUGH, fromBank, judgements, letsIn, poolIdOf, sameQuestion } from './harness.content-care.js';

// Bank questions that are already judged good and already checked, put into Kick Off in bulk (scripts/kickoff-bank-add.ts).
// The daily check finds such questions by itself but takes a few a day; this is for a load of hundreds. The same tests
// decide: the quality judge calls this very wording good, two checkers of different makers agree with it as it reads now
// in every language, no show or league holds it, and no live question asks the same.

type Db = typeof sql;
type Check = { item_id: string; checker: string; content_hash: string; verdict: string; review_run: string | null; checked_at: Date };
const GAME = 'zone_match';
export const BANK_ADD_ACTOR = 'bank add';
/** Names one load in the change log, so it can be taken back whole. */
export const BANK_ADD_RUN = /^[0-9]{8}-[a-z0-9-]{1,40}$/;
const reasonOfRun = (run: string) => `Judged good and checked before, loaded from the bank in run ${run}`;

/** Why a question judged good stays out, counted. */
export type LeftOut = 'notAllowed' | 'cannotBeAsked' | 'rewordedSince' | 'notChecked' | 'heldElsewhere' | 'asksTheSame' | 'categoryFull';
export interface CategoryAdd { category: string; before: number; added: number; left: Partial<Record<LeftOut, number>> }

const words = (v: unknown) => String((v as { en?: unknown } | null | undefined)?.en ?? '');

/**
 * Adds every such question inside the caller's transaction, at most `max` to a category. The long texts are read first
 * and their bank rows held, only then come the locks every publisher waits for; whatever decides is read under them.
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
  const read = agreed.length ? await tx<BankRow[]>`
    SELECT q.id, q.category_id, q.difficulty, q.prompt, qp.payload FROM questions q JOIN question_payloads qp ON qp.question_id = q.id
     WHERE q.id = ANY(${agreed.map((q) => q.id)}::uuid[]) AND ${rankedBankSql(true).open} ORDER BY q.id
       -- Held until they are in the pool: an edit of one waits, then is a new version.
       FOR SHARE OF q, qp` : [];

  // Every Kick Off publisher's order: the shows, the Weekend League, then publishing.
  await tx`SELECT pg_advisory_xact_lock(hashtext('harness_show_pack_build'))`;
  await tx`SELECT pg_advisory_xact_lock(hashtext('wl_content_allocation'))`;
  await tx`SELECT pg_advisory_xact_lock(hashtext(${ZONE_PUBLISH_LOCK}))`;
  const pool = new Map((await tx<Array<{ id: string; category: Record<string, unknown>; prompts: string[] }>>`
    SELECT payload->'category'->>'id' AS id, (array_agg(payload->'category' ORDER BY item_id))[1] AS category, array_agg(payload->'prompt'->>'en') AS prompts FROM room_pool
     WHERE game = ${GAME} AND enabled AND tags @> ARRAY['mcq']::text[] AND payload->'category'->>'id' ~ '^[0-9a-f-]{36}$' GROUP BY 1`).map((c) => [c.id, c]));
  const ours = waiting.filter((q) => pool.has(q.category_id));
  const rows = read.filter((r) => pool.has(r.category_id));
  const itemIds = rows.map((r) => poolIdOf(r.id));
  // Loaded by somebody else while the texts were read.
  const already = new Set((await tx<Array<{ item_id: string }>>`SELECT item_id FROM room_pool WHERE game = ${GAME} AND item_id = ANY(${itemIds}::text[])`).map((r) => r.item_id));
  const judged = await judgements(tx, itemIds);
  const checks = new Map<string, Check[]>();
  for (const c of await tx<Check[]>`SELECT item_id, checker, content_hash, verdict, review_run, checked_at FROM content_checks WHERE game = ${GAME} AND item_id = ANY(${itemIds}::text[])`) {
    checks.set(c.item_id, [...(checks.get(c.item_id) ?? []), c]);
  }

  const done = new Map<string, CategoryAdd & { asked: string[] }>();
  for (const q of ours) if (!done.has(q.category_id)) done.set(q.category_id, { category: words(pool.get(q.category_id)!.category.name) || q.category_id, before: pool.get(q.category_id)!.prompts.length, added: 0, left: {}, asked: [...pool.get(q.category_id)!.prompts] });
  const out = (categoryId: string, why: LeftOut) => { const { left } = done.get(categoryId)!; left[why] = (left[why] ?? 0) + 1; };
  const allowed = new Set(rows.map((r) => r.id));
  for (const q of ours) if (!good.get(poolIdOf(q.id))) out(q.category_id, 'notChecked'); else if (!allowed.has(q.id)) out(q.category_id, 'notAllowed');
  const ready: Array<NonNullable<ReturnType<typeof fromBank>> & { itemId: string; categoryId: string }> = [];
  for (const row of rows) {
    const c = fromBank(row, pool.get(row.category_id)!.category);
    const itemId = poolIdOf(row.id);
    if (already.has(itemId)) continue;
    if (!c) out(row.category_id, 'cannotBeAsked');
    else if (!letsIn(englishHash(c.payload), judged.get(itemId), [])) out(row.category_id, 'rewordedSince');
    else if (!loadable(checks.get(itemId) ?? [], contentHash(c.payload), 'mcq')) out(row.category_id, 'notChecked');
    else ready.push({ ...c, itemId, categoryId: row.category_id });
  }

  const taken = await heldElsewhere(tx as never, ready.map((c) => ({ item_id: c.itemId, prompt: c.payload.prompt })));
  // The same words anywhere in Kick Off, whatever the category: the database would store the second copy switched off.
  const keyed = ready.length ? await tx<Array<{ item_id: string; key: string; live: boolean }>>`
    SELECT f.item_id, zone_prompt_key(f.en) AS key, EXISTS (SELECT 1 FROM room_pool o WHERE o.game = ${GAME} AND o.enabled AND zone_prompt_key(o.payload->'prompt'->>'en') = zone_prompt_key(f.en)) AS live
      FROM unnest(${ready.map((c) => c.itemId)}::text[], ${ready.map((c) => words(c.payload.prompt))}::text[]) AS f(item_id, en)` : [];
  const keyOf = new Map(keyed.map((k) => [k.item_id, k.key]));
  const said = new Set(keyed.filter((k) => k.live).map((k) => k.key));
  const put: typeof ready = [];
  for (const c of ready) {
    const at = done.get(c.categoryId)!;
    const en = words(c.payload.prompt);
    if (taken.has(c.itemId)) out(c.categoryId, 'heldElsewhere');
    else if (said.has(keyOf.get(c.itemId)!) || at.asked.some((p) => sameQuestion(p, en))) out(c.categoryId, 'asksTheSame');
    else if (at.before + at.added >= ENOUGH || at.added >= max) out(c.categoryId, 'categoryFull');
    else { put.push(c); at.added += 1; at.asked.push(en); said.add(keyOf.get(c.itemId)!); }
  }

  await tx`SELECT set_config('quizball.content_actor', ${BANK_ADD_ACTOR}, true), set_config('quizball.content_reason', ${reasonOfRun(run)}, true)`;
  for (let i = 0; i < put.length; i += 200) {
    const part = put.slice(i, i + 200);
    const added = await tx<Array<{ enabled: boolean }>>`
      INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, enabled, tags)
      SELECT ${GAME}, x.item_id, x.difficulty, x.fingerprint, x.payload, true, ARRAY['mcq']::text[]
        FROM jsonb_to_recordset(${tx.json(part.map((c) => ({ item_id: c.itemId, difficulty: c.difficulty, fingerprint: c.fingerprint, payload: c.payload })) as never)}::jsonb)
          AS x(item_id text, difficulty text, fingerprint text, payload jsonb)
      RETURNING enabled`;
    // Tested above under the same lock, so the database has no reason to refuse one: if it did, nothing is kept.
    if (added.length !== part.length || added.some((r) => !r.enabled)) throw new Error('A question was stored switched off; nothing was added');
  }
  return {
    categories: [...done.values()].map(({ asked: _asked, ...c }) => c).sort((a, b) => a.before - b.before || a.category.localeCompare(b.category)),
    notThere: waiting.length - ours.length,
  };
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
       SELECT item_id FROM content_changes WHERE game = ${GAME} AND action = 'added' AND actor = ${BANK_ADD_ACTOR} AND reason = ${reasonOfRun(run)})
       AND NOT EXISTS (SELECT 1 FROM content_checks c WHERE c.game = p.game AND c.item_id = p.item_id AND c.checker = 'person' AND c.verdict = 'ok')`).count;
}
