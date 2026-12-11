import { sql } from '../../../../db/index.js';
import { logger } from '../../../../core/logger.js';
import { categoryStatsRepo } from '../../room.category-stats.js';
import { ZONE_NUMERICS_WANTED } from './zone-match.room.js';
import { ZONE_DRAFT_MIN } from './zone-match.engine.js';

/**
 * The categories a Quiz Match draft can offer: those of the private pool (room_pool, game zone_match, tag mcq) with at
 * least ZONE_PICKABLE_MIN well-formed questions. The floor is well above the ten a match deals, so someone who keeps
 * drafting the same categories keeps meeting questions they haven't seen. Names, art and how often players get a
 * category right — never a question or an answer. Cached per replica.
 */

/** Questions a category needs before a draft may offer it. */
export const ZONE_PICKABLE_MIN = 30;
/** Categories with at least the dealt ten that a match needs in all (its hands plus spares), and number questions. */
const MATCH_CATEGORIES = 12;
const MATCH_PER_CATEGORY = 10;
/** Number questions the dealer must end up with (it takes ZONE_NUMERICS_WANTED per difficulty at most). */
const MATCH_NUMERICS = 10;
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
}

let cached: { at: number; value: ZoneCategoryCatalog } | null = null;
let inflight: Promise<ZoneCategoryCatalog> | null = null;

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
  const numericRows = await sql<Array<{ difficulty: string; n: number }>>`
    SELECT difficulty, count(*)::int AS n FROM room_pool WHERE game = 'zone_match' AND enabled AND tags @> ARRAY['numeric']::text[]
    GROUP BY difficulty
  `;
  // The counts are a nicety: without them the catalog still serves (no accuracy shown).
  const accuracy = await categoryStatsRepo.globalAccuracy('zone_match').catch((error: unknown) => {
    logger.warn({ err: error }, 'Zone match category accuracy unavailable');
    return new Map<string, number>();
  });
  const wanted = ZONE_NUMERICS_WANTED as Record<string, number>;
  const numerics = numericRows.reduce((sum, r) => sum + Math.min(r.n, wanted[r.difficulty] ?? 0), 0);
  const categories = rows
    .filter((r) => r.questions >= ZONE_PICKABLE_MIN)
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
  const dealable = rows.filter((r) => r.questions >= MATCH_PER_CATEGORY).length;
  const ready = dealable >= MATCH_CATEGORIES && numerics >= MATCH_NUMERICS;
  return { categories, ready, choosable: ready && categories.length >= ZONE_DRAFT_MIN };
}

export const zoneCategoryCatalog = {
  async get(): Promise<ZoneCategoryCatalog> {
    if (cached && Date.now() - cached.at < CACHE_MS) return cached.value;
    inflight ??= load()
      .then((value) => {
        cached = { at: Date.now(), value };
        return value;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  },
};
