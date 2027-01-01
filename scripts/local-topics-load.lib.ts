import type { Sql } from 'postgres';
import { z } from 'zod';
import { ROOM_LOCALES } from '../src/modules/room/room.types.js';

const text = z.string().trim().min(1).max(400);
/** Every language of the game, none missing: nobody translates it later. */
const each = <T extends z.ZodTypeAny>(one: T) => z.object(Object.fromEntries(ROOM_LOCALES.map((l) => [l, one])) as Record<(typeof ROOM_LOCALES)[number], T>).strict();
const inAll = each(text);
/** As long as the page and a yes take it (harness.local-desk.pure.ts). */
const names = each(z.string().trim().min(1).max(120));
/** As the game keeps it: in every language, or in none ("in which year"). */
const unit = z.object(Object.fromEntries(ROOM_LOCALES.map((l) => [l, z.string().max(40)])) as Record<(typeof ROOM_LOCALES)[number], z.ZodString>).strict()
  .refine((u) => new Set(Object.values(u).map((s) => s === '')).size === 1, 'a unit in some languages only');
const numberSchema = z.object({
  fact: z.string().min(1).max(200), prompt: inAll, unit, value: z.number(), precision: z.literal(0), kind: z.string().regex(/^[a-z_]{1,40}$/), source: text, difficulty: z.enum(['easy', 'medium', 'hard']),
}).strict();
const topicSchema = z.object({
  slug: z.string().regex(/^(?!local-football-)[a-z0-9-]{1,80}$/), country: z.string().regex(/^[a-z]{2,8}$/), newCategory: z.string().uuid().nullable(), names,
  why: z.object({ en: text, ka: text }).strict(), direction: z.string().max(1000), imageUrl: z.string().url().startsWith('https://').max(500).nullable(), numbers: z.array(numberSchema).max(200),
}).strict();
export const topicsFileSchema = z.object({ topics: z.array(topicSchema).min(1).max(50) }).strict().refine((f) => new Set(f.topics.map((t) => t.slug)).size === f.topics.length, 'a topic is in the file twice');
export type TopicsFile = z.infer<typeof topicsFileSchema>;

/** Adds what is not there, and puts a topic nobody said yes to as the file has it. Numbers are told apart as Kick Off compares questions. */
export async function loadTopics(tx: Sql, file: TopicsFile, only?: string): Promise<Array<{ slug: string; topic: 'new' | 'as the file has it' | 'shown to somebody or begun, left as it is'; added: number; there: number }>> {
  if (only !== undefined && !file.topics.some((t) => t.slug === only)) throw new Error(`${only} is not in the file`);
  await locks(tx);
  const out = [];
  for (const t of file.topics.filter((x) => only === undefined || x.slug === only)) {
    const [had] = await tx<Array<{ id: string; free: boolean }>>`
      SELECT id, state = 'ready' AND NOT EXISTS (SELECT 1 FROM harness.local_desk_ideas i WHERE i.kind = 'topic' AND i.status = 'new' AND i.plan ->> 'topicId' = t.id::text) AS free
        FROM harness.local_topics t WHERE slug = ${t.slug} FOR UPDATE`;
    const row = { country: t.country, slug: t.slug, new_category: t.newCategory, names: tx.json(t.names), why: tx.json(t.why), direction: t.direction, image_url: t.imageUrl };
    // What a person sees is what a yes gets.
    if (had?.free) await tx`UPDATE harness.local_topics SET ${tx(row)} WHERE id = ${had.id}`;
    const id = had?.id ?? (await tx<[{ id: string }]>`INSERT INTO harness.local_topics ${tx(row)} RETURNING id`)[0].id;
    const added = t.numbers.length ? await tx`
      INSERT INTO harness.local_topic_numbers (topic_id, place, item, key, fact)
      SELECT ${id}::uuid, (SELECT coalesce(max(place), 0) FROM harness.local_topic_numbers WHERE topic_id = ${id}::uuid) + n, item - 'fact', zone_prompt_key(item->'prompt'->>'en'), item->>'fact'
        FROM jsonb_array_elements(${tx.json(t.numbers as never)}::jsonb) WITH ORDINALITY AS x (item, n)
      ON CONFLICT (topic_id, key) DO NOTHING RETURNING place` : [];
    out.push({ slug: t.slug, topic: !had ? 'new' as const : had.free ? 'as the file has it' as const : 'shown to somebody or begun, left as it is' as const, added: added.length, there: t.numbers.length - added.length });
  }
  return out;
}

/** In the order of a yes on the Local page (orders, then topics), so that neither waits for the other; and none is suggested while a file goes in. */
async function locks(tx: Sql): Promise<void> {
  await tx`SELECT pg_advisory_xact_lock(hashtext('local-desk-orders'))`;
  await tx`SELECT pg_advisory_xact_lock(hashtext('local-topics'))`;
}

export async function removeTopic(tx: Sql, slug: string): Promise<string> {
  await locks(tx);
  const [t] = await tx<Array<{ id: string; state: string }>>`SELECT id, state FROM harness.local_topics WHERE slug = ${slug} FOR UPDATE`;
  if (!t) return `${slug} is not there`;
  if (t.state === 'filling') throw new Error(`${slug} is being filled: stop it on the Local page first`);
  if (t.state === 'ready') {
    await tx`DELETE FROM harness.local_desk_ideas WHERE kind = 'topic' AND status = 'new' AND plan ->> 'topicId' = ${t.id}`;
    await tx`DELETE FROM harness.local_topics WHERE id = ${t.id}`;
    return `${slug}: taken out whole`;
  }
  const gone = await tx`DELETE FROM harness.local_topic_numbers WHERE topic_id = ${t.id} AND request_id IS NULL RETURNING place`;
  return `${slug} is ${t.state}: ${gone.length} number questions nobody was asked yet are taken out; what was handed to the checkers stays`;
}
