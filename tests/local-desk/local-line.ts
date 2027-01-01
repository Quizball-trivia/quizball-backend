import type { sql as Sql } from '../../src/db/index.js';
import { LANGS } from './desk-line.js';

// Plays the ordinary question line to its end, with invented football: what the agents wrote is put into harness.items, and
// the line's own last step (harness.publish_item) does the rest.

const said = (en: string) => Object.fromEntries(LANGS.map((l) => [l, l === 'en' ? en : `${l} ${en}`]));
export const written = (mark: string, right = 1) => ({
  prompt: said(`Who scored twice for Tarnwick in the ${mark} final?`),
  payload: { type: 'mcq_single', options: ['Arlan Moss', 'Teo Varga', 'Ilan Bruck', 'Mato Selik'].map((name, i) => ({ id: String(i), text: said(`${name} ${mark}`), is_correct: i === right })) },
});
export const SOURCES = [{ claim: 'Teo Varga scored both goals for Tarnwick in the final.', sources: ['https://www.orvel.example/final', 'https://tarn.example/cup'] }];

export function ordinaryLine(sql: typeof Sql) {
  const briefsOf = (order: string) => sql<Array<{ id: string; count: number; category_id: string; difficulty: string }>>`SELECT id, count, category_id, difficulty FROM harness.briefs WHERE order_id = ${order} ORDER BY created_at, difficulty`;
  /** One question on its way: planned and written, not yet through. */
  const write = async (brief: { id: string; category_id: string; difficulty: string }, stage = 'approved') =>
    (await sql<Array<{ id: string; version: number }>>`
      INSERT INTO harness.items (mode, contract_version, brief_id, category_id, difficulty, payload, sources, stage) VALUES ('classic', 1, ${brief.id}, ${brief.category_id}, ${brief.difficulty}, '{}', ${sql.json(SOURCES as never)}, ${stage}) RETURNING id, version`)[0]!;
  const publish = async (item: { id: string; version: number }, mark: string, status = 'published') => {
    const q = written(mark);
    return (await sql<Array<{ stage: string }>>`SELECT stage FROM harness.publish_item(${item.id}, ${item.version}, ${status}, ${sql.json(q.prompt)}, NULL, ${sql.json(q.payload as never)})`)[0]?.stage;
  };
  const close = (order: string) => sql`UPDATE harness.briefs SET status = 'done', updated_at = now() WHERE order_id = ${order} AND status = 'open'`;
  /** Everything of an order, by agents that are always right. */
  const all = async (order: string, mark: string): Promise<string[]> => {
    const ids: string[] = [];
    for (const b of await briefsOf(order)) for (let i = 0; i < b.count; i += 1) { const item = await write(b); await publish(item, `${mark} ${ids.length}`); ids.push(item.id); }
    await close(order);
    return ids;
  };
  return { briefsOf, write, publish, close, all };
}
