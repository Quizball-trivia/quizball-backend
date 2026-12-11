import type { Request, Response } from 'express';
import { z } from 'zod';
import { ConflictError, NotFoundError } from '../../../core/errors.js';
import { sql } from '../../../db/index.js';
import { paginationQuerySchema } from '../../../http/schemas/shared.js';
import { auction2ContentRepo } from './auction2-content.repo.js';
import { auction2ContentService, currentSeasonStartYear } from './auction2-content.service.js';
import {
  AUCTION2_MIN_POOL,
  auction2CategoryFiltersSchema,
  categoryRatingOf,
  type Auction2Category,
} from './auction2.categories.js';
import { AUCTION2_RATING_MAX, AUCTION2_RATING_MIN } from './auction2.ratings.js';

/**
 * CMS side of Auction 2.0: editors correct a footballer's rating and build the
 * categories matches draw their players from. Every write drops the pool
 * cache, so the next match sees it (matches already running keep their pool).
 */

const positionEnum = z.enum(['GK', 'DEF', 'MID', 'FWD']);
const titleSchema = z.record(z.string().trim().min(2).max(5), z.string().trim().min(1).max(80))
  .refine((title) => typeof title.en === 'string', { message: 'An English title is required' });

export const auction2PlayerIdParamSchema = z.object({ id: z.string().uuid() });
export const auction2CategoryIdParamSchema = z.object({ id: z.string().uuid() });
export const auction2SeasonIdParamSchema = z.object({ id: z.string().uuid() });

export const listAuction2RatingsQuerySchema = paginationQuerySchema.extend({
  search: z.string().trim().min(1).max(80).optional(),
  position_group: positionEnum.optional(),
  source: z.enum(['formula', 'manual']).optional(),
  sort: z.enum(['rating_desc', 'rating_asc', 'name']).default('rating_desc'),
});

/** `null` hands the rating back to the formula. */
export const updateAuction2RatingSchema = z.object({
  rating: z.number().int().min(AUCTION2_RATING_MIN).max(AUCTION2_RATING_MAX).nullable(),
});

const categoryBody = z.object({
  slug: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{1,62}$/),
  title: titleSchema,
  kind: z.enum(['current', 'season']),
  season_start_year: z.number().int().min(1990).max(2100).nullable().default(null),
  filters: auction2CategoryFiltersSchema.default({}),
  status: z.enum(['draft', 'active', 'archived']).default('draft'),
  in_ranked_rotation: z.boolean().default(false),
  sort_order: z.number().int().min(-1000).max(1000).default(0),
});
const seasonMatchesKind = (value: { kind?: string; season_start_year?: number | null }) => (
  value.kind === undefined || (value.kind === 'season') === (value.season_start_year !== null && value.season_start_year !== undefined)
);
export const createAuction2CategorySchema = categoryBody
  .refine(seasonMatchesKind, { message: 'A season category needs season_start_year; a current one must not have it' });
/** Slug and kind are fixed once a category exists: matches and history refer to them. */
export const updateAuction2CategorySchema = categoryBody.omit({ slug: true, kind: true }).partial();
export const previewAuction2CategorySchema = categoryBody.pick({ kind: true, season_start_year: true, filters: true })
  .refine(seasonMatchesKind, { message: 'A season category needs season_start_year; a current one must not have it' });

type ListRatingsQuery = z.infer<typeof listAuction2RatingsQuerySchema>;

function toCategoryJson(category: Auction2Category) {
  return {
    id: category.id,
    slug: category.slug,
    title: category.title,
    kind: category.kind,
    season_start_year: category.seasonStartYear,
    filters: category.filters,
    status: category.status,
    in_ranked_rotation: category.inRankedRotation,
    sort_order: category.sortOrder,
  };
}

async function previewJson(category: Auction2Category) {
  const preview = await auction2ContentService.previewCategory(category);
  const players = (['GK', 'DEF', 'MID', 'FWD'] as const).flatMap((position) => preview.pool[position] ?? []);
  const ratings = players.map((player) => player.rating ?? 0).sort((a, b) => a - b);
  return {
    counts: preview.counts,
    minimum: AUCTION2_MIN_POOL,
    shortfall: preview.shortfall,
    playable: preview.playable,
    total: players.length,
    rating: ratings.length === 0 ? null : {
      min: ratings[0],
      median: ratings[Math.floor(ratings.length / 2)],
      max: ratings[ratings.length - 1],
    },
    // The best players the category would put up, so an editor can see at a glance it is the right crowd.
    sample: [...players]
      .sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0))
      .slice(0, 24)
      .map((player) => ({
        id: player.id, name: player.name, position_group: player.positionGroup, rating: player.rating ?? null,
        image_url: player.imageUrl ?? null, current_club: player.currentClub ?? null, league: player.league ?? null,
      })),
  };
}

/** A category ranked matches may draw must be able to fill four squads. */
async function assertPlayableIfRanked(category: Auction2Category): Promise<void> {
  if (category.status !== 'active' || !category.inRankedRotation) return;
  const preview = await auction2ContentService.previewCategory(category);
  if (!preview.playable) {
    throw new ConflictError('This category does not have enough players for a ranked match', {
      counts: preview.counts, minimum: AUCTION2_MIN_POOL, shortfall: preview.shortfall,
    });
  }
}

interface RatingRow {
  id: string; name: string; position_group: string; current_club: string | null; nationality: string | null;
  image_url: string | null; current_value_eur: string | null; auction_rating: number | null; auction_rating_source: string;
  total?: string;
}
const ratingJson = (row: RatingRow) => ({
  id: row.id,
  name: row.name,
  position_group: row.position_group,
  current_club: row.current_club,
  nationality: row.nationality,
  image_url: row.image_url,
  current_value_eur: row.current_value_eur === null ? null : Number(row.current_value_eur),
  rating: row.auction_rating,
  rating_source: row.auction_rating_source,
});

// Same gate as the match pool: a footballer with a published card.
const hasPublishedCard = sql`EXISTS (
  SELECT 1 FROM player_clue_cards pcc WHERE pcc.football_player_id = fp.id AND pcc.status = 'published'
)`;

/** What the formula gives this player today, ignoring any stored rating; null when it has nothing to go on. */
async function formulaRatingToday(playerId: string): Promise<number | null> {
  const now = new Date();
  const rows = await auction2ContentRepo.listCurrentCandidates(currentSeasonStartYear(now) - 1);
  const row = rows.find((candidate) => candidate.footballPlayerId === playerId);
  return row ? categoryRatingOf({ ...row, auctionRating: null }, 'current', now) : null;
}

async function formulaRatingForSeason(seasonId: string): Promise<number | null> {
  const [season] = await sql<{ football_player_id: string; season_start_year: number }[]>`
    SELECT football_player_id, season_start_year FROM player_season_snapshots WHERE id = ${seasonId}
  `;
  if (!season) return null;
  const rows = await auction2ContentRepo.listSeasonCandidates(season.season_start_year);
  const row = rows.find((candidate) => candidate.footballPlayerId === season.football_player_id);
  return row?.season
    ? categoryRatingOf({ ...row, season: { ...row.season, rating: null } }, 'season', new Date())
    : null;
}

export const auction2AdminController = {
  async listRatings(req: Request, res: Response): Promise<void> {
    const query = req.validated.query as ListRatingsQuery;
    const order = query.sort === 'name'
      ? sql`fp.name ASC`
      : query.sort === 'rating_asc'
        ? sql`fp.auction_rating ASC NULLS LAST, fp.name ASC`
        : sql`fp.auction_rating DESC NULLS LAST, fp.name ASC`;
    const rows = await sql<RatingRow[]>`
      SELECT fp.id, fp.name, fp.position_group, fp.current_club, fp.nationality, fp.image_url,
             fp.current_value_eur::text, fp.auction_rating, fp.auction_rating_source,
             count(*) OVER ()::text AS total
      FROM football_players fp
      WHERE fp.position_group IN ('GK', 'DEF', 'MID', 'FWD')
        AND ${hasPublishedCard}
        ${query.search ? sql`AND fp.name ILIKE ${`%${query.search.replace(/[\\%_]/g, '\\$&')}%`}` : sql``}
        ${query.position_group ? sql`AND fp.position_group = ${query.position_group}` : sql``}
        ${query.source ? sql`AND fp.auction_rating_source = ${query.source}` : sql``}
      ORDER BY ${order}
      LIMIT ${query.limit} OFFSET ${(query.page - 1) * query.limit}
    `;
    const total = rows[0]?.total ? Number(rows[0].total) : 0;
    res.json({
      data: rows.map(ratingJson),
      page: query.page,
      limit: query.limit,
      total,
      total_pages: Math.max(1, Math.ceil(total / query.limit)),
    });
  },

  async getPlayerRatings(req: Request, res: Response): Promise<void> {
    const { id } = req.validated.params as { id: string };
    const [player] = await sql<RatingRow[]>`
      SELECT fp.id, fp.name, fp.position_group, fp.current_club, fp.nationality, fp.image_url,
             fp.current_value_eur::text, fp.auction_rating, fp.auction_rating_source
      FROM football_players fp WHERE fp.id = ${id}
    `;
    if (!player) throw new NotFoundError('Footballer not found');
    const seasons = await sql<{
      id: string; season_start_year: number; league_name: string | null; age: number | null; apps: number | null;
      goals: number | null; assists: number | null; minutes: number | null; value_eur: string | null;
      rating: number | null; rating_source: string;
    }[]>`
      SELECT id, season_start_year, league_name, age, apps, goals, assists, minutes, value_eur::text, rating, rating_source
      FROM player_season_snapshots WHERE football_player_id = ${id}
      ORDER BY season_start_year DESC
    `;
    res.json({
      ...ratingJson(player),
      seasons: seasons.map((season) => ({
        ...season,
        value_eur: season.value_eur === null ? null : Number(season.value_eur),
      })),
    });
  },

  async updateRating(req: Request, res: Response): Promise<void> {
    const { id } = req.validated.params as { id: string };
    const body = req.validated.body as z.infer<typeof updateAuction2RatingSchema>;
    // Handing a rating back to the formula stores what the formula says now, so the list keeps showing a number.
    const rating = body.rating ?? await formulaRatingToday(id);
    const [row] = await sql<RatingRow[]>`
      UPDATE football_players fp
      SET auction_rating = ${rating}, auction_rating_source = ${body.rating === null ? 'formula' : 'manual'}
      WHERE fp.id = ${id}
      RETURNING fp.id, fp.name, fp.position_group, fp.current_club, fp.nationality, fp.image_url,
                fp.current_value_eur::text, fp.auction_rating, fp.auction_rating_source
    `;
    if (!row) throw new NotFoundError('Footballer not found');
    auction2ContentService.clearCache();
    res.json(ratingJson(row));
  },

  async updateSeasonRating(req: Request, res: Response): Promise<void> {
    const { id } = req.validated.params as { id: string };
    const body = req.validated.body as z.infer<typeof updateAuction2RatingSchema>;
    const rating = body.rating ?? await formulaRatingForSeason(id);
    const [row] = await sql<{ id: string; rating: number | null; rating_source: string }[]>`
      UPDATE player_season_snapshots
      SET rating = ${rating}, rating_source = ${body.rating === null ? 'formula' : 'manual'}
      WHERE id = ${id}
      RETURNING id, rating, rating_source
    `;
    if (!row) throw new NotFoundError('Season not found');
    auction2ContentService.clearCache();
    res.json(row);
  },

  async listCategories(_req: Request, res: Response): Promise<void> {
    const categories = await auction2ContentRepo.listCategories();
    const previews = await Promise.all(categories.map((category) => auction2ContentService.previewCategory(category)));
    res.json({
      data: categories.map((category, index) => ({
        ...toCategoryJson(category),
        counts: previews[index].counts,
        playable: previews[index].playable,
      })),
      minimum: AUCTION2_MIN_POOL,
    });
  },

  /** Values the filter form can offer: leagues and nationalities that actually occur among auction footballers. */
  async categoryOptions(_req: Request, res: Response): Promise<void> {
    const leagues = await sql<{ league_name: string; players: string }[]>`
      SELECT s.league_name, count(DISTINCT fp.id)::text AS players
      FROM player_season_snapshots s
      JOIN football_players fp ON fp.id = s.football_player_id
      WHERE s.league_name IS NOT NULL AND ${hasPublishedCard}
      GROUP BY s.league_name ORDER BY count(DISTINCT fp.id) DESC
    `;
    const nationalities = await sql<{ nationality: string; players: string }[]>`
      SELECT fp.nationality, count(*)::text AS players
      FROM football_players fp
      WHERE fp.nationality IS NOT NULL AND ${hasPublishedCard}
      GROUP BY fp.nationality ORDER BY count(*) DESC
    `;
    const seasons = await sql<{ season_start_year: number; players: string }[]>`
      SELECT s.season_start_year, count(DISTINCT fp.id)::text AS players
      FROM player_season_snapshots s
      JOIN football_players fp ON fp.id = s.football_player_id
      WHERE ${hasPublishedCard}
      GROUP BY s.season_start_year ORDER BY s.season_start_year DESC
    `;
    res.json({
      leagues: leagues.map((row) => ({ value: row.league_name, players: Number(row.players) })),
      nationalities: nationalities.map((row) => ({ value: row.nationality, players: Number(row.players) })),
      seasons: seasons.map((row) => ({ value: row.season_start_year, players: Number(row.players) })),
      minimum: AUCTION2_MIN_POOL,
      rating: { min: AUCTION2_RATING_MIN, max: AUCTION2_RATING_MAX },
    });
  },

  async getCategory(req: Request, res: Response): Promise<void> {
    const { id } = req.validated.params as { id: string };
    const category = await auction2ContentRepo.getCategory(id);
    if (!category) throw new NotFoundError('Category not found');
    res.json({ ...toCategoryJson(category), preview: await previewJson(category) });
  },

  /** What a category with these settings would serve, before saving anything. */
  async previewCategory(req: Request, res: Response): Promise<void> {
    const body = req.validated.body as z.infer<typeof previewAuction2CategorySchema>;
    res.json(await previewJson({
      id: 'preview', slug: 'preview', title: {}, kind: body.kind, seasonStartYear: body.season_start_year,
      filters: body.filters, status: 'draft', inRankedRotation: false, sortOrder: 0,
    }));
  },

  async createCategory(req: Request, res: Response): Promise<void> {
    const body = req.validated.body as z.infer<typeof createAuction2CategorySchema>;
    if (await auction2ContentRepo.getCategory(body.slug)) throw new ConflictError('A category with this slug already exists');
    await assertPlayableIfRanked({
      id: 'new', slug: body.slug, title: body.title, kind: body.kind, seasonStartYear: body.season_start_year,
      filters: body.filters, status: body.status, inRankedRotation: body.in_ranked_rotation, sortOrder: body.sort_order,
    });
    const [row] = await sql<{ id: string }[]>`
      INSERT INTO auction_categories (slug, title, kind, season_start_year, filters, status, in_ranked_rotation, sort_order)
      VALUES (${body.slug}, ${sql.json(body.title)}, ${body.kind}, ${body.season_start_year},
              ${sql.json(body.filters)}, ${body.status}, ${body.in_ranked_rotation}, ${body.sort_order})
      RETURNING id
    `;
    auction2ContentService.clearCache();
    const created = await auction2ContentRepo.getCategory(row.id);
    res.status(201).json({ ...toCategoryJson(created!), preview: await previewJson(created!) });
  },

  async updateCategory(req: Request, res: Response): Promise<void> {
    const { id } = req.validated.params as { id: string };
    const body = req.validated.body as z.infer<typeof updateAuction2CategorySchema>;
    const current = await auction2ContentRepo.getCategory(id);
    if (!current) throw new NotFoundError('Category not found');
    const next: Auction2Category = {
      ...current,
      title: body.title ?? current.title,
      seasonStartYear: body.season_start_year === undefined ? current.seasonStartYear : body.season_start_year,
      filters: body.filters ?? current.filters,
      status: body.status ?? current.status,
      inRankedRotation: body.in_ranked_rotation ?? current.inRankedRotation,
      sortOrder: body.sort_order ?? current.sortOrder,
    };
    if ((next.kind === 'season') !== (next.seasonStartYear !== null)) {
      throw new ConflictError('A season category needs season_start_year; a current one must not have it');
    }
    await assertPlayableIfRanked(next);
    await sql`
      UPDATE auction_categories
      SET title = ${sql.json(next.title)}, season_start_year = ${next.seasonStartYear},
          filters = ${sql.json(next.filters)}, status = ${next.status},
          in_ranked_rotation = ${next.inRankedRotation}, sort_order = ${next.sortOrder}
      WHERE id = ${id}
    `;
    auction2ContentService.clearCache();
    const saved = await auction2ContentRepo.getCategory(id);
    res.json({ ...toCategoryJson(saved!), preview: await previewJson(saved!) });
  },
};
