import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { d501CategorySchema, type D501Category } from '../darts501/darts501.content.js';
import { versionOf } from '../darts501/darts501.seed.js';
import { releaseDay } from '../daily/daily.calendar.js';
import { inEveryLanguage } from './harness.duel-days.js';

// Friends and online play boards of their own, apart from the calendar. A person loaded thirty for Darts 501, so people
// who play often met the same ones again. The boards of days played more than a month ago come in too: anybody can open
// such a day with its answers, and nobody plays it for the table any more. Asked are only those the Quality Reader
// calls good; each is read once, before it is asked (harness.quality.ts).

/** Set on a board that came from a day: "day:2026-10-24". */
export const DAY_TAG = 'day:';
const DAYS_AGO = 30;
const GAME = 'darts501';

export interface PastBoard { itemId: string; difficulty: string; fingerprint: string; payload: D501Category; day: string }

/** Pure: a day's board as rooms keep it, or null when it is no board they can deal, or lacks a language. */
export function boardOfDay(day: string, category: unknown): PastBoard | null {
  const parsed = d501CategorySchema.safeParse(category);
  if (!parsed.success || !inEveryLanguage(parsed.data)) return null;
  return { itemId: parsed.data.id, difficulty: parsed.data.tier, fingerprint: String(versionOf(parsed.data)), payload: parsed.data, day };
}

export interface BoardsMoved { added: number; asked: number; out: number }

export const roomDays = {
  /** The boards of days that became old enough, and again those corrected since. They wait, switched off, until the reader has called them good. */
  async bringIn(today: string = releaseDay(new Date())): Promise<number> {
    const days = await sql<Array<{ day: string; category: unknown }>>`
      SELECT d.day::text AS day, d.category FROM darts501_days d LEFT JOIN room_pool p ON p.game = ${GAME} AND p.item_id = d.category ->> 'id'
       WHERE d.day < ${today}::date - ${DAYS_AGO}::int AND (p.item_id IS NULL OR (p.tags @> ARRAY[${DAY_TAG} || d.day::text] AND d.updated_at > p.updated_at))
       ORDER BY d.day DESC LIMIT 10`;
    const boards = days.flatMap((d) => boardOfDay(d.day, d.category) ?? []);
    if (boards.length === 0) return 0;
    const [done] = await sql<Array<{ added: number }>>`
      WITH s AS MATERIALIZED (
        SELECT * FROM jsonb_to_recordset(${sql.json(boards.map((b) => ({ item_id: b.itemId, difficulty: b.difficulty, fingerprint: b.fingerprint, payload: b.payload, day: b.day })) as never)}::jsonb)
          AS s(item_id text, difficulty text, fingerprint text, payload jsonb, day text)
      ), had AS MATERIALIZED (
        SELECT p.item_id, p.payload IS DISTINCT FROM s.payload AS other FROM room_pool p JOIN s USING (item_id) WHERE p.game = ${GAME}
      ), unsaid AS (
        -- What was said of a board was about its old words and numbers.
        DELETE FROM harness.quality_readings q USING had WHERE q.game = ${GAME} AND q.shelf = 'room' AND q.item_id = ${GAME} || ':' || had.item_id AND had.other
      ), kept AS (
        INSERT INTO room_pool AS p (game, item_id, difficulty, fingerprint, payload, enabled, tags)
        SELECT ${GAME}, item_id, difficulty, fingerprint, payload, false, ARRAY[${DAY_TAG} || day] FROM s
        ON CONFLICT (game, item_id) DO UPDATE SET difficulty = excluded.difficulty, fingerprint = excluded.fingerprint, payload = excluded.payload, updated_at = now()
          WHERE p.tags @> excluded.tags
        RETURNING p.item_id
      ) SELECT count(*) FILTER (WHERE item_id NOT IN (SELECT item_id FROM had))::int AS added FROM kept`;
    return done!.added;
  },

  /** Asked are the good ones: called good, with no doubt whether they are true, and called bad by nobody, here or on their day. (updated_at stays: it says when a board was taken from its day.) */
  async settle(on: boolean): Promise<Pick<BoardsMoved, 'asked' | 'out'>> {
    const moved = await sql<Array<{ enabled: boolean }>>`
      UPDATE room_pool p SET enabled = w.ok FROM (
        SELECT d.item_id, ${on} AND coalesce(q.verdict = 'good' AND q.doubt = '', false)
            AND NOT EXISTS (SELECT 1 FROM harness.content_marks m WHERE m.mark = 'bad' AND m.game = ${GAME}
              AND ((m.shelf = 'room' AND m.item_id = d.game || ':' || d.item_id) OR (m.shelf = 'days' AND split_part(m.item_id, ':', 1) = substr(t, ${DAY_TAG.length + 1}::int)))) AS ok
          FROM room_pool d CROSS JOIN unnest(d.tags) t LEFT JOIN harness.quality_readings q ON q.game = ${GAME} AND q.shelf = 'room' AND q.item_id = d.game || ':' || d.item_id
         WHERE d.game = ${GAME} AND t LIKE ${`${DAY_TAG}%`}) w
       WHERE p.game = ${GAME} AND p.item_id = w.item_id AND p.enabled <> w.ok
      RETURNING p.enabled`;
    return { asked: moved.filter((m) => m.enabled).length, out: moved.filter((m) => !m.enabled).length };
  },

  /** The loop's round. With the switch off none of them is asked, and none comes in. */
  async runDue(): Promise<BoardsMoved> {
    const [rules] = await sql<Array<{ on: boolean }>>`SELECT coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = 'rooms.past_days'), false) AS on`;
    const on = rules?.on ?? false;
    // A board called bad must leave whatever else is wrong.
    const added = on ? await roomDays.bringIn().catch((err: unknown) => { logger.warn({ err }, 'Darts 501 rooms: no boards of past days'); return 0; }) : 0;
    const moved = { added, ...(await roomDays.settle(on)) };
    if (moved.added + moved.asked + moved.out > 0) logger.info(moved, 'Darts 501 rooms took boards of days played long ago');
    return moved;
  },

  /** Boards that wait for the reader's word, the newest day first. */
  async unread(limit: number): Promise<string[]> {
    const rows = await sql<Array<{ id: string }>>`
      SELECT p.game || ':' || p.item_id AS id FROM room_pool p, unnest(p.tags) t
       WHERE p.game = ${GAME} AND t LIKE ${`${DAY_TAG}%`} AND NOT p.enabled
         AND NOT EXISTS (SELECT 1 FROM harness.quality_readings q WHERE q.game = ${GAME} AND q.shelf = 'room' AND q.item_id = p.game || ':' || p.item_id)
       ORDER BY t DESC LIMIT ${limit}`;
    return rows.map((r) => r.id);
  },
};
