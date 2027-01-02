import { sql } from '../../db/index.js';
import { findShowPack } from '../weekend-league/show-packs/index.js';
import { SHOW_PACK_SLUGS, showPackSlots } from '../weekend-league/show-packs/show-pack.js';

// The Longshot questions of a Monday show that is still to come, for the Answer Tester (harness.answer-tester.ts): read
// from the stored pack, which the show plays. What the tester finds stays on its list in HQ; nothing is written into the
// pack by itself, a person loads it before the show.

type Db = typeof sql;
const SLUG = SHOW_PACK_SLUGS[0];
const ID = /^(\d{4}-\d{2}-\d{2}):(\d+)$/;

/** The host has pressed Start, or that show is over. (The weekly show runs as a free event of its own: `is_test`, with a host.) */
export const showBegan = (db: Db, day: ReturnType<typeof sql>) => db`
  EXISTS (SELECT 1 FROM wl_tournaments t WHERE t.is_test AND t.config ? 'host_email' AND t.config->>'event_slug' = ${SLUG} AND t.config->>'event_date' = ${day}::text
           AND (t.qualifier_starts_at IS NOT NULL OR t.status IN ('completed', 'cancelled', 'voided')))`;

export interface ShowSky { id: string; day: string; payload: Record<string, unknown>; evaluation: Record<string, unknown> }
/** The typed questions with many answers, in the order of the show. A question is known by its show and its place. */
async function questionsOf(day: string): Promise<ShowSky[]> {
  const pack = await findShowPack(SLUG, day);
  return pack ? showPackSlots(pack).filter((s) => s.kind === 'sky_shot').map((s, i) => ({ id: `${day}:${i}`, day, payload: s.payload as ShowSky['payload'], evaluation: s.evaluation as ShowSky['evaluation'] })) : [];
}
export async function comingShowSky(from: string): Promise<ShowSky[]> {
  const days = await sql<Array<{ day: string }>>`
    SELECT p.event_date::text AS day FROM wl_show_packs p WHERE p.slug = ${SLUG} AND p.event_date >= ${from}::date AND NOT ${showBegan(sql, sql`p.event_date`)} ORDER BY p.event_date LIMIT 2`;
  return (await Promise.all(days.map(({ day }) => questionsOf(day)))).flat();
}
export const isShowSkyId = (id: string): boolean => ID.test(id);
export async function openShowSky(id: string): Promise<ShowSky | null> {
  const day = ID.exec(id)?.[1];
  return day ? (await questionsOf(day)).find((q) => q.id === id) ?? null : null;
}
