import { isAuction2ManagerStyle, type Auction2ManagerCard } from './auction2.managers.js';
import { sql } from '../../../db/index.js';
import type { PositionGroup } from '../auction.types.js';
import {
  auction2CategoryFiltersSchema,
  type Auction2CandidateRow,
  type Auction2Category,
  type Auction2CategoryKind,
  type Auction2CategoryStatus,
} from './auction2.categories.js';
import { audienceCodes, type Auction2AudienceMember, type Auction2Pack, type Auction2PackCardRow, type Auction2PackStatus, type Auction2RatingBasis } from './auction2.packs.js';
import { isAuction2Position, type Auction2Position } from './auction2.positions.js';
import { isAuction2PlayerType, type Auction2PlayerType } from './auction2.player-types.js';

interface CategoryDbRow {
  id: string;
  slug: string;
  title: unknown;
  kind: string;
  season_start_year: number | null;
  filters: unknown;
  status: string;
  in_ranked_rotation: boolean;
  sort_order: number;
}

interface CandidateDbRow {
  football_player_id: string;
  name: string;
  image_url: string | null;
  position_group: string;
  current_club: string | null;
  nationality: string | null;
  date_of_birth: string | Date | null;
  current_value_eur: string | number | null;
  peak_value_eur: string | number | null;
  auction_rating: number | null;
  season_start_year: number | null;
  league_name: string | null;
  season_age: number | null;
  apps: number | null;
  goals: number | null;
  assists: number | null;
  minutes: number | null;
  clean_sheets: number | null;
  season_value_eur: string | number | null;
  season_rating: number | null;
}

const toNumber = (value: string | number | null): number | null => {
  if (value === null) return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

function mapCategory(row: CategoryDbRow): Auction2Category {
  // A malformed filter must not widen the pool to "everyone": treat it as a category that matches nobody.
  const filters = auction2CategoryFiltersSchema.safeParse(row.filters ?? {});
  const title: Record<string, string> = {};
  if (row.title && typeof row.title === 'object') {
    for (const [locale, text] of Object.entries(row.title as Record<string, unknown>)) {
      if (typeof text === 'string' && text.trim()) title[locale] = text;
    }
  }
  return {
    id: row.id,
    slug: row.slug,
    title,
    kind: row.kind as Auction2CategoryKind,
    seasonStartYear: row.season_start_year,
    filters: filters.success ? filters.data : { includePlayerIds: [] },
    status: row.status as Auction2CategoryStatus,
    inRankedRotation: row.in_ranked_rotation,
    sortOrder: row.sort_order,
  };
}

function mapCandidate(row: CandidateDbRow): Auction2CandidateRow {
  return {
    footballPlayerId: row.football_player_id,
    name: row.name,
    imageUrl: row.image_url,
    positionGroup: row.position_group as PositionGroup,
    currentClub: row.current_club,
    nationality: row.nationality,
    dateOfBirth: row.date_of_birth,
    currentValueEur: toNumber(row.current_value_eur),
    peakValueEur: toNumber(row.peak_value_eur),
    auctionRating: row.auction_rating,
    season: row.season_start_year === null || row.league_name === null
      ? null
      : {
          seasonStartYear: row.season_start_year,
          leagueName: row.league_name,
          age: row.season_age,
          apps: row.apps ?? 0,
          goals: row.goals ?? 0,
          assists: row.assists,
          minutes: row.minutes ?? 0,
          cleanSheets: row.clean_sheets,
          valueEur: toNumber(row.season_value_eur),
          rating: row.season_rating,
        },
  };
}

const categoryColumns = sql`id, slug, title, kind, season_start_year, filters, status, in_ranked_rotation, sort_order`;

/**
 * A footballer is auction content once an editor has published a card for him
 * (in any language): that is the existing "reviewed, has a usable photo" gate.
 * Auction 2.0 shows no clue text, so the pool is per footballer, not per card.
 */
const eligiblePlayer = sql`
  fp.active_status = 'active'
  AND fp.image_url IS NOT NULL
  AND fp.position_group IN ('GK', 'DEF', 'MID', 'FWD')
  AND EXISTS (
    SELECT 1 FROM player_clue_cards pcc
    WHERE pcc.football_player_id = fp.id AND pcc.status = 'published'
  )
`;

const candidateColumns = sql`
  fp.id AS football_player_id, fp.name, fp.image_url, fp.position_group, fp.current_club,
  fp.nationality, fp.date_of_birth, fp.current_value_eur, fp.peak_value_eur, fp.auction_rating,
  s.season_start_year, s.league_name, s.age AS season_age, s.apps, s.goals, s.assists, s.minutes,
  s.clean_sheets, s.value_eur AS season_value_eur, s.rating AS season_rating
`;

interface PackDbRow {
  id: string; slug: string; title: unknown; rating_basis: string; status: string; in_ranked_rotation: boolean; sort_order: number;
  audience_countries: unknown; audience_languages: unknown;
}

function mapPack(row: PackDbRow): Auction2Pack {
  const title: Record<string, string> = {};
  if (row.title && typeof row.title === 'object') {
    for (const [locale, text] of Object.entries(row.title as Record<string, unknown>)) {
      if (typeof text === 'string' && text.trim()) title[locale] = text;
    }
  }
  return {
    id: row.id,
    slug: row.slug,
    title,
    ratingBasis: row.rating_basis as Auction2RatingBasis,
    status: row.status as Auction2PackStatus,
    inRankedRotation: row.in_ranked_rotation,
    sortOrder: row.sort_order,
    audienceCountries: audienceCodes(row.audience_countries, 'upper'),
    audienceLanguages: audienceCodes(row.audience_languages, 'lower'),
  };
}

// The audience is read through to_jsonb so that a database without those columns yet answers "for everyone" instead of failing.
const packColumns = sql`id, slug, title, rating_basis, status, in_ranked_rotation, sort_order,
  to_jsonb(auction_packs) -> 'audience_countries' AS audience_countries,
  to_jsonb(auction_packs) -> 'audience_languages' AS audience_languages`;

/**
 * The pack tables arrive with their own migration; until it has run in an
 * environment the game must keep working on categories, so "no such table"
 * reads as "no packs".
 */
async function ifPacksExist<T>(query: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await query();
  } catch (error) {
    if ((error as { code?: string }).code === '42P01' || (error as { code?: string }).code === '42703') return fallback;
    throw error;
  }
}

/**
 * Exact positions of a pack's footballers. Read on its own so that a database
 * the positions migration has not reached yet still serves its packs: the
 * cards simply come without positions, and nobody is ever out of position.
 */
async function listPackPositions(packId: string): Promise<Map<string, { position: Auction2Position | null; altPositions: Auction2Position[]; playerType: Auction2PlayerType | null }>> {
  try {
    const rows = await sql<{ football_player_id: string; position: string | null; alt_positions: string[] | null; player_type: string | null }[]>`
      SELECT fp.id AS football_player_id, fp.auction_position AS position, fp.auction_alt_positions AS alt_positions,
             -- (Read this way a database without the column yet answers "no type" instead of failing.)
             to_jsonb(fp) ->> 'auction_player_type' AS player_type
      FROM auction_pack_cards c
      JOIN football_players fp ON fp.id = c.football_player_id
      WHERE c.pack_id = ${packId} AND fp.auction_position IS NOT NULL
    `;
    return new Map(rows.map((row) => [row.football_player_id, {
      position: isAuction2Position(row.position) ? row.position : null,
      altPositions: (row.alt_positions ?? []).filter(isAuction2Position),
      playerType: isAuction2PlayerType(row.player_type) ? row.player_type : null,
    }]));
  } catch (error) {
    if ((error as { code?: string }).code === '42703') return new Map();
    throw error;
  }
}

export interface Auction2PhotoCredit {
  name: string;
  sourceUrl: string;
  author: string | null;
  licence: string;
  licenceUrl: string | null;
}

/**
 * The freely licensed picture of each of a pack's footballers. Null when the
 * database has no such table yet: the caller then keeps the pictures it had.
 */
async function listPackPhotos(packId: string): Promise<Map<string, string> | null> {
  try {
    const rows = await sql<{ football_player_id: string; image_url: string }[]>`
      SELECT ph.football_player_id, ph.image_url
      FROM auction_pack_cards c
      JOIN auction2_player_photos ph ON ph.football_player_id = c.football_player_id
      WHERE c.pack_id = ${packId}
    `;
    return new Map(rows.map((row) => [row.football_player_id, row.image_url]));
  } catch (error) {
    if ((error as { code?: string }).code === '42P01') return null;
    throw error;
  }
}

/** The managers' pictures, credited like the players'. An environment without the table or its credit columns has none. */
async function listManagerPhotoCredits(): Promise<Auction2PhotoCredit[]> {
  try {
    const rows = await sql<{ name: string; source_url: string; author: string | null; licence: string; licence_url: string | null }[]>`
      SELECT name, photo_source_url AS source_url, photo_author AS author, photo_licence AS licence, photo_licence_url AS licence_url
      FROM auction2_managers
      WHERE image_url IS NOT NULL AND photo_source_url IS NOT NULL AND photo_licence IS NOT NULL
    `;
    return rows.map((row) => ({ name: row.name, sourceUrl: row.source_url, author: row.author, licence: row.licence, licenceUrl: row.licence_url }));
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === '42P01' || code === '42703') return [];
    throw error;
  }
}

export const auction2ContentRepo = {
  /** Who took each picture the auction shows, and under which licence: the credits page. */
  async listPhotoCredits(): Promise<Auction2PhotoCredit[]> {
    try {
      const rows = await sql<{ name: string; source_url: string; author: string | null; licence: string; licence_url: string | null }[]>`
        SELECT fp.name, ph.source_url, ph.author, ph.licence, ph.licence_url
        FROM auction2_player_photos ph
        JOIN football_players fp ON fp.id = ph.football_player_id
        ORDER BY fp.name
      `;
      const credits = rows.map((row) => ({ name: row.name, sourceUrl: row.source_url, author: row.author, licence: row.licence, licenceUrl: row.licence_url }));
      return [...credits, ...await listManagerPhotoCredits()].sort((a, b) => a.name.localeCompare(b.name));
    } catch (error) {
      if ((error as { code?: string }).code === '42P01') return [];
      throw error;
    }
  },

  /** Country and language of the people at a table, as their profiles have them. Someone not found counts as unknown. */
  async listAudienceMembers(userIds: readonly string[]): Promise<Auction2AudienceMember[]> {
    if (userIds.length === 0) return [];
    const rows = await sql<{ id: string; country: string | null; preferred_language: string | null }[]>`
      SELECT id, country, preferred_language FROM users WHERE id = ANY(${[...userIds]}::uuid[])
    `;
    const byId = new Map(rows.map((row) => [row.id, row]));
    return userIds.map((id) => ({ country: byId.get(id)?.country ?? null, language: byId.get(id)?.preferred_language ?? null }));
  },

  /**
   * The managers of a pack: the ones a match played with it puts up. An environment without the tables simply has
   * none, and matches run without that stage.
   */
  async listManagers(packId: string): Promise<Auction2ManagerCard[]> {
    try {
      const rows = await sql<{ id: string; name: string; image_url: string | null; style: string }[]>`
        SELECT m.id, m.name, m.image_url, m.style
        FROM auction_pack_managers pm
        JOIN auction2_managers m ON m.id = pm.manager_id
        WHERE pm.pack_id = ${packId} AND m.active
        ORDER BY m.name
      `;
      return rows.flatMap((row) => (isAuction2ManagerStyle(row.style)
        ? [{ id: row.id, name: row.name, imageUrl: row.image_url, style: row.style }]
        : []));
    } catch (error) {
      const code = (error as { code?: string }).code;
      // 22P02: a match of the pre-pack model carries a category id, which is not a pack's.
      if (code === '42P01' || code === '22P02') return [];
      throw error;
    }
  },

  async listRankedPacks(): Promise<Auction2Pack[]> {
    return ifPacksExist(async () => {
      const rows = await sql<PackDbRow[]>`
        SELECT ${packColumns} FROM auction_packs
        WHERE status = 'active' AND in_ranked_rotation
        ORDER BY sort_order, slug
      `;
      return rows.map(mapPack);
    }, []);
  },

  async listPacks(): Promise<Auction2Pack[]> {
    return ifPacksExist(async () => {
      const rows = await sql<PackDbRow[]>`SELECT ${packColumns} FROM auction_packs ORDER BY sort_order, slug`;
      return rows.map(mapPack);
    }, []);
  },

  async getPack(id: string): Promise<Auction2Pack | null> {
    return ifPacksExist(async () => {
      const rows = await sql<PackDbRow[]>`SELECT ${packColumns} FROM auction_packs WHERE id = ${id}`;
      return rows[0] ? mapPack(rows[0]) : null;
    }, null);
  },

  /** Every footballer of a pack, with both of his ratings and the picture we are free to show. */
  async listPackCards(packId: string): Promise<Auction2PackCardRow[]> {
    return ifPacksExist(async () => {
      const rows = await sql<{
        football_player_id: string; name: string; image_url: string | null; nationality: string | null;
        current_club: string | null; position_group: string | null; prime: number | null; today: number | null; today_card: boolean; born_year: number | null;
      }[]>`
        SELECT fp.id AS football_player_id, fp.name, fp.image_url, fp.nationality, fp.current_club,
               COALESCE(c.position_group, fp.position_group) AS position_group,
               fp.auction_prime_rating AS prime, fp.auction_rating AS today, c.today_card,
               EXTRACT(YEAR FROM fp.date_of_birth)::int AS born_year
        FROM auction_pack_cards c
        JOIN football_players fp ON fp.id = c.football_player_id
        WHERE c.pack_id = ${packId}
      `;
      const positions = await listPackPositions(packId);
      const photos = await listPackPhotos(packId);
      return rows.map((row) => ({
        footballPlayerId: row.football_player_id,
        name: row.name,
        // Only a picture we are free to use; without one he is shown by his initials.
        imageUrl: photos ? photos.get(row.football_player_id) ?? null : row.image_url,
        nationality: row.nationality,
        currentClub: row.current_club,
        positionGroup: row.position_group as PositionGroup | null,
        primeRating: row.prime,
        todayRating: row.today,
        todayCard: row.today_card,
        position: positions.get(row.football_player_id)?.position ?? null,
        altPositions: positions.get(row.football_player_id)?.altPositions ?? [],
        playerType: positions.get(row.football_player_id)?.playerType ?? null,
        bornYear: row.born_year ?? null,
      }));
    }, []);
  },

  async listCategories(): Promise<Auction2Category[]> {
    const rows = await sql<CategoryDbRow[]>`
      SELECT ${categoryColumns} FROM auction_categories ORDER BY sort_order, slug
    `;
    return rows.map(mapCategory);
  },

  async listRankedCategories(): Promise<Auction2Category[]> {
    const rows = await sql<CategoryDbRow[]>`
      SELECT ${categoryColumns} FROM auction_categories
      WHERE status = 'active' AND in_ranked_rotation
      ORDER BY sort_order, slug
    `;
    return rows.map(mapCategory);
  },

  async getCategory(idOrSlug: string): Promise<Auction2Category | null> {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSlug);
    const rows = isUuid
      ? await sql<CategoryDbRow[]>`SELECT ${categoryColumns} FROM auction_categories WHERE id = ${idOrSlug}`
      : await sql<CategoryDbRow[]>`SELECT ${categoryColumns} FROM auction_categories WHERE slug = ${idOrSlug}`;
    return rows[0] ? mapCategory(rows[0]) : null;
  },

  /**
   * Players as they are today, each with his latest league season from
   * `recentSinceYear` on (form for the rating formula, league for filters).
   */
  async listCurrentCandidates(recentSinceYear: number): Promise<Auction2CandidateRow[]> {
    const rows = await sql<CandidateDbRow[]>`
      SELECT ${candidateColumns}
      FROM football_players fp
      LEFT JOIN LATERAL (
        SELECT pss.*
        FROM player_season_snapshots pss
        WHERE pss.football_player_id = fp.id AND pss.season_start_year >= ${recentSinceYear}
        ORDER BY pss.season_start_year DESC
        LIMIT 1
      ) s ON true
      WHERE ${eligiblePlayer}
        AND fp.current_value_eur IS NOT NULL
    `;
    return rows.map(mapCandidate);
  },

  /** Players as they were in one season: only those with a league season that year. */
  async listSeasonCandidates(seasonStartYear: number): Promise<Auction2CandidateRow[]> {
    const rows = await sql<CandidateDbRow[]>`
      SELECT ${candidateColumns}
      FROM football_players fp
      JOIN player_season_snapshots s
        ON s.football_player_id = fp.id AND s.season_start_year = ${seasonStartYear}
      WHERE ${eligiblePlayer}
    `;
    return rows.map(mapCandidate);
  },
};
