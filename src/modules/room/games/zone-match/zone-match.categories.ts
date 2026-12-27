import { sql } from '../../../../db/index.js';
import { logger } from '../../../../core/logger.js';
import { categoryStatsRepo } from '../../room.category-stats.js';
import { ZONE_STATS_PER_CATEGORY } from './zone-match.room.js';
import { ZONE_DRAFT_MIN } from './zone-match.engine.js';
import { worldCupTopic, type MergedTopic } from './zone-match.topics.js';

/**
 * The categories a Quiz Match draft can offer: those of the private pool (room_pool, game zone_match, tag mcq) with at
 * least ZONE_PICKABLE_MIN well-formed questions and ZONE_PICKABLE_STATS_MIN number questions of their own (tag stat).
 * The floors are well above what a match deals, so someone who keeps drafting the same categories keeps meeting
 * questions they haven't seen. Names, art and how often players get a
 * category right — never a question or an answer. Cached per replica.
 */

/** Questions a category needs before a draft may offer it. */
export const ZONE_PICKABLE_MIN = 30;
/** Number questions of its own a category needs before a draft may offer it. */
export const ZONE_PICKABLE_STATS_MIN = 12;
/** Categories with at least the dealt ten (and their number questions) that a match needs in all. */
export const MATCH_CATEGORIES = 12;
export const MATCH_PER_CATEGORY = 10;
const CACHE_MS = 10 * 60_000;

export interface ZoneCategoryEntry {
  id: string;
  name: Record<string, string>;
  imageUrl: string | null;
  icon: string | null;
  questions: number;
  /** Percent of answers right (0–100) over every signed-in player, once enough are in; null before that. */
  accuracy: number | null;
}

export interface ZoneCategoryCatalog {
  categories: ZoneCategoryEntry[];
  /** The pool can start a match at all (else the queue would only retry). */
  ready: boolean;
  /** Enough categories to draft from; when not, matches are dealt at random. */
  choosable: boolean;
  /** Every category a random deal can fill (ten questions and its number questions), draftable or not. */
  dealable?: string[];
  /** Categories with questions here but too few of a kind to be drafted, for HQ. */
  filling?: Array<{ id: string; questions: number; numbers: number }>;
  /** Categories a match shows as one (the World Cup). */
  merged?: MergedTopic | null;
}

/** `oldSince`: when the catalog given was read, if it could not be read again since. */
interface CatalogRead { value: ZoneCategoryCatalog; oldSince: number | null }

let cached: { at: number; value: ZoneCategoryCatalog } | null = null;
/** The last catalog read (up to an hour old), kept through forget(): a failed read serves it, so random deals still fill twelve categories. */
let lastGood: { at: number; value: ZoneCategoryCatalog } | null = null;
const LAST_GOOD_MS = 60 * 60_000;
/** Bumped by forget(): a read begun before a change is not kept as the catalog after it. */
let generation = 0;
let inflight: Promise<CatalogRead> | null = null;

async function load(): Promise<ZoneCategoryCatalog> {
  // The same shape checks the dealer's schema makes on the fields that matter (4 options, an index in range, English
  // text), so a listed category isn't one whose rows the dealer would throw away.
  const rows = await sql<Array<{ id: string; category: Record<string, unknown>; questions: number }>>`
    SELECT p.payload->'category'->>'id' AS id, (array_agg(p.payload->'category'))[1] AS category, count(*)::int AS questions
    FROM room_pool p
    WHERE p.game = 'zone_match' AND p.enabled AND p.tags @> ARRAY['mcq']::text[]
      AND p.payload->'category'->>'id' IS NOT NULL
      AND jsonb_typeof(p.payload->'options') = 'array' AND jsonb_array_length(p.payload->'options') = 4
      -- Each option is text per language (an object), as the dealer's schema wants.
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p.payload->'options') AS o(v) WHERE jsonb_typeof(o.v) <> 'object')
      AND jsonb_typeof(p.payload->'prompt') = 'object' AND jsonb_typeof(p.payload->'category'->'name') = 'object'
      AND (p.payload->>'correctIndex') ~ '^[0-3]$'
      AND coalesce(p.payload->'prompt'->>'en', '') <> ''
    GROUP BY 1
  `;
  const statRows = await sql<Array<{ id: string; n: number }>>`
    SELECT payload->'category'->>'id' AS id, count(*)::int AS n FROM room_pool
    WHERE game = 'zone_match' AND enabled AND tags @> ARRAY['stat']::text[] AND payload->'category'->>'id' IS NOT NULL
      AND jsonb_typeof(payload->'value') = 'number' AND coalesce(payload->'prompt'->>'en', '') <> ''
    GROUP BY 1
  `;
  const stats = new Map(statRows.map((r) => [r.id, r.n]));
  const statsOf = (id: string) => stats.get(id) ?? 0;
  // The counts are a nicety: without them the catalog still serves (no accuracy shown).
  const accuracy = await categoryStatsRepo.globalAccuracy('zone_match').catch((error: unknown) => {
    logger.warn({ err: error }, 'Zone match category accuracy unavailable');
    return new Map<string, number>();
  });
  const categories = rows
    .filter((r) => r.questions >= ZONE_PICKABLE_MIN && statsOf(r.id) >= ZONE_PICKABLE_STATS_MIN)
    .map((r) => {
      const c = r.category ?? {};
      const name = c.name && typeof c.name === 'object' ? (c.name as Record<string, string>) : {};
      return {
        id: r.id,
        name,
        imageUrl: typeof c.imageUrl === 'string' ? c.imageUrl : null,
        icon: typeof c.icon === 'string' ? c.icon : null,
        questions: r.questions,
        accuracy: accuracy.get(r.id) ?? null,
      };
    })
    .sort((a, b) => (a.name.en ?? a.id).localeCompare(b.name.en ?? b.id));
  const written = new Map(rows.map((r) => [r.id, r.questions]));
  const filling = [...new Set([...written.keys(), ...stats.keys()])].map((id) => ({ id, questions: written.get(id) ?? 0, numbers: statsOf(id) }))
    .filter((c) => c.questions < ZONE_PICKABLE_MIN || c.numbers < ZONE_PICKABLE_STATS_MIN);
  const dealable = rows.filter((r) => r.questions >= MATCH_PER_CATEGORY && statsOf(r.id) >= ZONE_STATS_PER_CATEGORY).map((r) => r.id);
  const ready = dealable.length >= MATCH_CATEGORIES;
  // Without the slugs every category stands on its own, as before.
  const slugs = await sql<Array<{ id: string; slug: string | null }>>`
    SELECT id::text AS id, slug FROM categories WHERE id::text = ANY(${categories.map((c) => c.id)}::text[])
  `.catch((error: unknown) => {
    logger.warn({ err: error }, 'Zone match category slugs unavailable: the World Cup is not joined');
    return [];
  });
  const topic = worldCupTopic(slugs);
  // Joined only while enough cards are left for both kinds of deal: a match that can start always beats a tidier screen.
  const left = (ids: string[]) => ids.filter((id) => id === topic?.into || !topic?.ids.includes(id)).length;
  const merged = topic && left(categories.map((c) => c.id)) >= ZONE_DRAFT_MIN && left(dealable) >= MATCH_CATEGORIES ? topic : null;
  return { categories, ready, choosable: ready && categories.length >= ZONE_DRAFT_MIN, dealable, filling, merged };
}

/**
 * Just the ids of the categories a random match can fill, in one small query: what the dealer uses when the catalog
 * cannot be read, so it still deals each category its own quota (a global sample over 70+ categories rarely fills twelve).
 */
export async function zoneDealableIdsDirect(): Promise<string[]> {
  const rows = await sql<Array<{ id: string }>>`
    SELECT payload->'category'->>'id' AS id FROM room_pool
     WHERE game = 'zone_match' AND enabled AND payload->'category'->>'id' IS NOT NULL
     GROUP BY 1
    HAVING count(*) FILTER (WHERE tags @> ARRAY['mcq']::text[]) >= ${MATCH_PER_CATEGORY}
       AND count(*) FILTER (WHERE tags @> ARRAY['stat']::text[]) >= ${ZONE_STATS_PER_CATEGORY}`;
  return rows.map((r) => r.id);
}

export const zoneCategoryCatalog = {
  /** A question was switched on or off: this replica reads the pool again (the others within CACHE_MS). */
  forget(): void {
    cached = null;
    inflight = null;
    generation += 1;
  },
  async get(): Promise<ZoneCategoryCatalog> {
    return (await zoneCategoryCatalog.read()).value;
  },
  async read(): Promise<CatalogRead> {
    if (cached && Date.now() - cached.at < CACHE_MS) return { value: cached.value, oldSince: null };
    if (inflight) return inflight;
    const started = generation;
    // A replica with no catalog yet tries a failed read once more before dealing without one.
    const read = load().catch((error: unknown) => (lastGood ? Promise.reject(error) : load()));
    const current: Promise<CatalogRead> = read
      .then((value) => {
        if (started === generation) {
          cached = { at: Date.now(), value };
          lastGood = { at: Date.now(), value };
        }
        return { value, oldSince: null };
      })
      .catch((error: unknown) => {
        if (!lastGood || Date.now() - lastGood.at > LAST_GOOD_MS) throw error;
        // Not cached: the next call reads again.
        logger.warn({ err: error }, 'Zone match catalog read failed: serving the last one read');
        return { value: lastGood.value, oldSince: lastGood.at };
      })
      .finally(() => {
        if (inflight === current) inflight = null;
      });
    inflight = current;
    return current;
  },
};
