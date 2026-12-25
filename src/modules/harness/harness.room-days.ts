import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { d501CategorySchema, type D501Category } from '../darts501/darts501.content.js';
import { versionOf } from '../darts501/darts501.seed.js';
import { releaseDay } from '../daily/daily.calendar.js';
import { inEveryLanguage } from './harness.duel-days.js';
import type { PoolRow as StoredRow } from './harness.game-shelves.js';
import { alone, daysToLookAt, forget, letIn, lookedAt, readOtherwise, withoutBad, wordsOf, type Came, type Moved } from './harness.past-days.js';

// Friends and online play boards of their own, apart from the calendar. A person loaded thirty for Darts 501, so people
// who play often met the same ones again. The boards of days played more than a month ago come in too: anybody can open
// such a day with its answers, and nobody plays it for the table any more. Asked are only those the Quality Reader
// calls good; each is read once, before it is asked (harness.quality.ts).

/** Set on a board that came from a day: "day:2026-10-24". */
export const DAY_TAG = 'day:';
const GAME = 'darts501';

export interface PastBoard { itemId: string; difficulty: string; fingerprint: string; payload: D501Category; day: string }

/** Pure: a day's board as rooms keep it, or null when it is no board they can deal, or lacks a language. */
export function boardOfDay(day: string, category: unknown): PastBoard | null {
  const parsed = d501CategorySchema.safeParse(category);
  if (!parsed.success || !inEveryLanguage(parsed.data)) return null;
  return { itemId: parsed.data.id, difficulty: parsed.data.tier, fingerprint: String(versionOf(parsed.data)), payload: parsed.data, day };
}

const PLACE = { game: GAME, shelf: 'room' } as const;
const AT_ONCE = 30;

export const roomDays = {
  /** The boards of days that became old enough, and again those of days changed since. They wait, switched off, until the reader has called them good. */
  async bringIn(today: string = releaseDay(new Date())): Promise<number> {
    return (await alone(GAME, async (tx) => {
      const days = await daysToLookAt<{ category: unknown }>(tx, {
        game: GAME, table: 'darts501_days', columns: 'd.category',
        loaded: { table: 'room_pool', where: `NOT EXISTS (SELECT 1 FROM unnest(tags) t WHERE t LIKE '${DAY_TAG}%')` },
      }, today, AT_ONCE);
      if (days.length === 0) return 0;
      const tags = days.map((d) => `${DAY_TAG}${d.day}`);
      const boards = days.flatMap((d) => boardOfDay(d.day, d.category) ?? []);
      const there = await tx<Array<StoredRow & { fingerprint: string }>>`
        SELECT game, item_id, difficulty, enabled, payload, tags, created_at, 1 AS total, fingerprint FROM room_pool
         WHERE game = ${GAME} AND (item_id = ANY(${boards.map((b) => b.itemId)}::text[]) OR fingerprint = ANY(${boards.map((b) => b.fingerprint)}::text[]) OR tags && ${tags}::text[])`;
      const had = there.filter((r) => r.tags.some((t) => tags.includes(t)));
      // Every board once: what is there from elsewhere stays, and of two days with the same board the newer one gives it.
      const others = there.filter((r) => !had.includes(r));
      const seen = new Set(others.flatMap((r) => [r.item_id, `#${r.fingerprint}`]));
      const come = boards.filter((b) => !seen.has(b.itemId) && !seen.has(`#${b.fingerprint}`) && seen.add(b.itemId) && seen.add(`#${b.fingerprint}`));
      const [before, after] = [await wordsOf(had), await wordsOf(come.map((b) => ({ game: GAME, item_id: b.itemId, difficulty: b.difficulty, enabled: false, payload: b.payload, tags: [], created_at: new Date(), total: 1 })))];
      const gone = had.filter((r) => !after.has(r.item_id)).map((r) => r.item_id);
      const other = had.filter((r) => after.has(r.item_id) && after.get(r.item_id) !== before.get(r.item_id)).map((r) => r.item_id);
      await forget(tx, PLACE, [...gone, ...other].map((id) => `${GAME}:${id}`));
      if (gone.length > 0) {
        await tx`DELETE FROM room_pool WHERE game = ${GAME} AND item_id = ANY(${gone}::text[]) AND tags && ${tags}::text[]`;
        // Another day may have the board that left, and give it now.
        await tx`DELETE FROM harness.past_days p USING darts501_days d WHERE p.game = ${GAME} AND p.day = d.day AND d.category ->> 'id' = ANY(${gone}::text[])`;
      }
      // Out of the way first: two boards may have changed places.
      const kept = had.filter((r) => after.has(r.item_id)).map((r) => r.item_id);
      if (kept.length > 0) await tx`UPDATE room_pool SET fingerprint = 'again:' || item_id WHERE game = ${GAME} AND item_id = ANY(${kept}::text[])`;
      await tx`
        INSERT INTO room_pool AS p (game, item_id, difficulty, fingerprint, payload, enabled, tags)
        SELECT ${GAME}, item_id, difficulty, fingerprint, payload, false, ARRAY[${DAY_TAG} || day]
          FROM jsonb_to_recordset(${tx.json(come.map((b) => ({ item_id: b.itemId, difficulty: b.difficulty, fingerprint: b.fingerprint, payload: b.payload, day: b.day })) as never)}::jsonb) AS s(item_id text, difficulty text, fingerprint text, payload jsonb, day text)
        ON CONFLICT (game, item_id) DO UPDATE SET difficulty = excluded.difficulty, fingerprint = excluded.fingerprint, payload = excluded.payload, tags = excluded.tags,
          enabled = p.enabled AND NOT (p.item_id = ANY(${other}::text[])), updated_at = now()
          WHERE p.tags && ${tags}::text[]`;
      await lookedAt(tx, GAME, days);
      return come.length - kept.length;
    })) ?? 0;
  },

  /** Asked are the good ones: called good, with no doubt whether they are true, and called bad by nobody, here or on their day. */
  async settle(on: boolean): Promise<Moved> {
    return (await alone(GAME, async (tx) => {
      const rowsOf = (ids: string[]) => tx<StoredRow[]>`SELECT game, item_id, difficulty, enabled, payload, tags, created_at, 1 AS total FROM room_pool WHERE game = ${GAME} AND item_id = ANY(${ids}::text[])`;
      const came = await tx<Came[]>`
        SELECT d.item_id AS id, d.enabled, NULL AS held, '{}'::text[] AS twins, coalesce(q.verdict = 'good' AND q.doubt = '', false)
              AND NOT EXISTS (SELECT 1 FROM harness.content_marks m WHERE m.mark = 'bad' AND m.game = ${GAME} AND m.shelf = 'days' AND split_part(m.item_id, ':', 1) = substr(t, ${DAY_TAG.length + 1}::int)) AS good,
            (SELECT array_agg(m.title) FROM harness.content_marks m WHERE m.mark = 'bad' AND m.game = ${GAME} AND m.shelf = 'room' AND m.item_id = d.game || ':' || d.item_id) AS marks
          FROM room_pool d CROSS JOIN unnest(d.tags) t LEFT JOIN harness.quality_readings q ON q.game = ${GAME} AND q.shelf = 'room' AND q.item_id = d.game || ':' || d.item_id
         WHERE d.game = ${GAME} AND t LIKE ${`${DAY_TAG}%`} ORDER BY t DESC`;
      return letIn(on ? await withoutBad(came, rowsOf) : [...came], [], on, async (ids) => readOtherwise(tx, PLACE, await rowsOf(ids)), (changed) => tx`
        UPDATE room_pool p SET enabled = c.enabled FROM jsonb_to_recordset(${tx.json(changed as never)}::jsonb) AS c(id text, enabled boolean) WHERE p.game = ${GAME} AND p.item_id = c.id`);
    })) ?? { asked: 0, out: 0 };
  },

  /** The loop's round. With the switch off none of them is asked, and none comes in. */
  async runDue(): Promise<Moved & { added: number }> {
    const [rules] = await sql<Array<{ on: boolean }>>`SELECT coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = 'rooms.past_days'), false) AS on`;
    const on = rules?.on ?? false;
    // A board called bad must leave whatever else is wrong.
    const added = on ? await roomDays.bringIn().catch((err: unknown) => { logger.warn({ err }, 'Darts 501 rooms: no boards of past days'); return 0; }) : 0;
    const moved = { added, ...(await roomDays.settle(on)) };
    if (moved.added + moved.asked + moved.out > 0) logger.info(moved, 'Darts 501 rooms took boards of days played long ago');
    return moved;
  },

  /** Boards that wait for the reader's word, the newest day first. None while they are not wanted. */
  async unread(limit: number): Promise<string[]> {
    const rows = await sql<Array<{ id: string }>>`
      SELECT p.game || ':' || p.item_id AS id FROM room_pool p, unnest(p.tags) t
       WHERE p.game = ${GAME} AND t LIKE ${`${DAY_TAG}%`} AND NOT p.enabled AND EXISTS (SELECT 1 FROM harness.policies WHERE key = 'rooms.past_days' AND value = 'true'::jsonb)
         AND NOT EXISTS (SELECT 1 FROM harness.quality_readings q WHERE q.game = ${GAME} AND q.shelf = 'room' AND q.item_id = p.game || ':' || p.item_id)
       ORDER BY t DESC LIMIT ${limit}`;
    return rows.map((r) => r.id);
  },
};
