import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { z } from 'zod';
import sharp from 'sharp';
import { config } from '../../../core/config.js';
import { isSupportedIsoCountryCode } from '../../../core/country.js';
import { BadRequestError, ConflictError, ExternalServiceError, NotFoundError } from '../../../core/errors.js';
import { sql } from '../../../db/index.js';
import { paginationQuerySchema } from '../../../http/schemas/shared.js';
import { POSITION_GROUPS } from '../auction.constants.js';
import type { PositionGroup } from '../auction.types.js';
import { auction2ContentRepo } from './auction2-content.repo.js';
import { auction2ContentService } from './auction2-content.service.js';
import {
  AUCTION2_DECK_BANDS,
  AUCTION2_DECK_SIZE,
  AUCTION2_PACK_MINIMUM,
  audienceCodes,
  buildPackPool,
  deckBandOf,
  deckQuota,
  isPackPlayable,
  packCardProblems,
  packCardsOf,
  packCounts,
  packShortfall,
  simulatePackDeal,
  dealOrder,
  type Auction2DeckBand,
  type Auction2Pack,
  type Auction2PackCardRow,
} from './auction2.packs.js';
import { isAuction2PlayerType, typeFitsPosition, type Auction2PlayerType } from './auction2.player-types.js';
import { AUCTION2_LINE_POSITIONS, AUCTION2_POSITIONS, type Auction2Position } from './auction2.positions.js';
import { AUCTION2_SEAT_COUNT } from './auction2.constants.js';
import { assertOneFace, assertOneFaceAt } from './auction2.faces.js';
import { isAuction2ManagerStyle } from './auction2.managers.js';
import { AUCTION2_RATING_MAX, AUCTION2_RATING_MIN } from './auction2.ratings.js';

/**
 * HQ side of the packs: an editor builds a pack, sees which of its footballers
 * cannot be dealt yet and why, and gives a footballer what a card needs: the
 * exact position he plays, the others he has played, and a picture we are free
 * to show. Every write drops the pool cache, so the next match sees it.
 */

const lineEnum = z.enum(['GK', 'DEF', 'MID', 'FWD']);
const positionEnum = z.enum(AUCTION2_POSITIONS);
const playerTypeEnum = z.custom<Auction2PlayerType>(isAuction2PlayerType, { message: 'Unknown player type' });
const titleSchema = z.record(z.string().trim().min(2).max(5), z.string().trim().min(1).max(80))
  .refine((title) => typeof title.en === 'string', { message: 'An English title is required' });
const ratingSchema = z.number().int().min(AUCTION2_RATING_MIN).max(AUCTION2_RATING_MAX);
const urlSchema = z.string().trim().url().max(2000).refine((url) => /^https:\/\//i.test(url), { message: 'An https address is required' });

export const auction2PackIdParamSchema = z.object({ id: z.string().uuid() });
export const auction2PackCardParamSchema = z.object({ id: z.string().uuid(), playerId: z.string().uuid() });

export const createAuction2PackSchema = z.object({
  slug: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{1,62}$/),
  title: titleSchema,
  rating_basis: z.enum(['prime', 'today', 'mixed']).default('mixed'),
});
/** The slug is fixed once a pack exists: matches and history refer to it. */
export const updateAuction2PackSchema = z.object({
  title: titleSchema,
  rating_basis: z.enum(['prime', 'today', 'mixed']),
  status: z.enum(['draft', 'active', 'archived']),
  in_ranked_rotation: z.boolean(),
  sort_order: z.number().int().min(-1000).max(1000),
  /** Both empty = for everyone. Otherwise only tables whose people all belong, by country or by language, draw the pack. */
  audience_countries: z.array(z.string().trim().toUpperCase().refine(isSupportedIsoCountryCode, { message: 'Unknown country code' })).max(50),
  audience_languages: z.array(z.string().trim().toLowerCase().regex(/^[a-z]{2,3}$/)).max(20),
}).partial().refine((body) => Object.keys(body).length > 0, { message: 'Nothing to change' });

export const addAuction2PackCardsSchema = z.object({
  player_ids: z.array(z.string().uuid()).min(1).max(200),
});
/** `position_group: null` files him back in the line he has on his own record. */
export const updateAuction2PackCardSchema = z.object({
  position_group: lineEnum.nullable(),
  today_card: z.boolean(),
}).partial().refine((body) => Object.keys(body).length > 0, { message: 'Nothing to change' });

export const listAuction2PackPlayersQuerySchema = paginationQuerySchema.extend({
  search: z.string().trim().min(1).max(80).optional(),
  position_group: lineEnum.optional(),
  /** Leave out the footballers this pack already holds. */
  not_in_pack: z.string().uuid().optional(),
  /** Only footballers a card could be made of right now. */
  ready: z.enum(['true', 'false']).optional(),
  /** Also footballers nobody has rated yet: a rating given in HQ makes one a card. Without a search they would bury everyone else. */
  unrated: z.enum(['true']).optional(),
});

/** The managers of the pack, as a whole list: who is not named is taken out of it. */
export const setAuction2PackManagersSchema = z.object({
  manager_ids: z.array(z.string().uuid().toLowerCase()).max(200),
});

/** `seed` replays a deal already looked at; without one a new match is dealt. */
export const simulateAuction2PackSchema = z.object({
  seed: z.string().trim().min(1).max(80).optional(),
});

/** Everything a card needs that lives on the footballer, not on a pack. A field left out is not touched. */
export const updateAuction2PackPlayerSchema = z.object({
  position: positionEnum.nullable(),
  alt_positions: z.array(positionEnum).max(6),
  /** What kind of player he is; null: all-round. */
  player_type: playerTypeEnum.nullable(),
  prime_rating: ratingSchema.nullable(),
  today_rating: ratingSchema.nullable(),
  photo: z.object({
    image_url: urlSchema,
    source_url: urlSchema,
    author: z.string().trim().min(1).max(200).nullable().default(null),
    licence: z.string().trim().min(1).max(120),
    licence_url: urlSchema.nullable().default(null),
  }).nullable(),
}).partial().refine((body) => Object.keys(body).length > 0, { message: 'Nothing to change' });

/**
 * A footballer the database does not have yet, so a card can be made of him. He starts with nothing a card
 * needs but his line: the rating, the exact position and the picture are given in the editor afterwards.
 */
export const createAuction2PackPlayerSchema = z.object({
  name: z.string().trim().min(2).max(80),
  position_group: lineEnum,
  nationality: z.string().trim().min(2).max(60).nullable().default(null),
  current_club: z.string().trim().min(1).max(80).nullable().default(null),
  // A real day of the calendar: 31 February would otherwise be read as a day in March and stored as that.
  date_of_birth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine((value) => { const time = Date.parse(`${value}T00:00:00Z`); return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === value; }, { message: 'Not a date' })
    .nullable().default(null),
  /** Retired: only ever a prime card. */
  retired: z.boolean().default(false),
  /** Set after the editor has been shown the footballers of the same name and still wants a new one. */
  allow_same_name: z.boolean().default(false),
});

/** A picture from the editor's own computer, as base64. The server frames it like every other card picture. */
export const uploadAuction2PlayerPhotoSchema = z.object({
  image_base64: z.string().min(100).max(950_000).regex(/^[A-Za-z0-9+/=]+$/),
});

/** Every card picture is one square of this many pixels. */
export const AUCTION2_PHOTO_SIZE = 512;

/** One framing for every card: a square from the top of the picture, where the face is, at one size. */
export async function frameAuction2CardPhoto(source: Buffer): Promise<Buffer> {
  return sharp(source, { limitInputPixels: 40_000_000 })
    .rotate()
    .resize(AUCTION2_PHOTO_SIZE, AUCTION2_PHOTO_SIZE, { fit: 'cover', position: 'top' })
    .webp({ quality: 84 })
    .toBuffer();
}

interface PlayerRow {
  id: string; name: string; nationality: string | null; current_club: string | null; date_of_birth: Date | string | null;
  own_line: string | null; position: string | null; alt_positions: string[] | null; player_type: string | null;
  prime: number | null; today: number | null;
  photo_url: string | null; photo_source_url: string | null; photo_author: string | null; photo_licence: string | null; photo_licence_url: string | null;
  packs?: string[] | null; total?: string;
}
interface CardRow extends PlayerRow { line_override: string | null; today_card: boolean }

const playerColumns = sql`
  fp.id, fp.name, fp.nationality, fp.current_club, fp.date_of_birth, fp.position_group AS own_line,
  fp.auction_position AS position, fp.auction_alt_positions AS alt_positions, fp.auction_player_type AS player_type,
  fp.auction_prime_rating AS prime, fp.auction_rating AS today,
  ph.image_url AS photo_url, ph.source_url AS photo_source_url, ph.author AS photo_author,
  ph.licence AS photo_licence, ph.licence_url AS photo_licence_url
`;
const playerJoins = sql`LEFT JOIN auction2_player_photos ph ON ph.football_player_id = fp.id`;

const isLine = (value: string | null): value is PositionGroup => value !== null && (POSITION_GROUPS as readonly string[]).includes(value);
const isPosition = (value: string | null): value is Auction2Position => value !== null && (AUCTION2_POSITIONS as readonly string[]).includes(value);

/** The footballer as the pool builder reads him, filed in `line`. */
function asPackRow(row: PlayerRow, line: string | null, todayCard: boolean): Auction2PackCardRow {
  return {
    footballPlayerId: row.id,
    name: row.name,
    imageUrl: row.photo_url,
    nationality: row.nationality,
    currentClub: row.current_club,
    positionGroup: isLine(line) ? line : null,
    primeRating: row.prime,
    todayRating: row.today,
    todayCard,
    position: isPosition(row.position) ? row.position : null,
    altPositions: (row.alt_positions ?? []).filter(isPosition),
    playerType: isAuction2PlayerType(row.player_type) ? row.player_type : null,
  };
}

function playerJson(row: PlayerRow) {
  return {
    id: row.id,
    name: row.name,
    nationality: row.nationality,
    current_club: row.current_club,
    birth_year: row.date_of_birth ? new Date(row.date_of_birth).getUTCFullYear() : null,
    position_group: isLine(row.own_line) ? row.own_line : null,
    position: isPosition(row.position) ? row.position : null,
    alt_positions: (row.alt_positions ?? []).filter(isPosition),
    player_type: isAuction2PlayerType(row.player_type) ? row.player_type : null,
    prime_rating: row.prime,
    today_rating: row.today,
    photo: row.photo_url === null ? null : {
      image_url: row.photo_url, source_url: row.photo_source_url, author: row.photo_author,
      licence: row.photo_licence, licence_url: row.photo_licence_url,
    },
  };
}

function cardJson(row: CardRow, pack: Auction2Pack) {
  const line = row.line_override ?? row.own_line;
  const packRow = asPackRow(row, line, row.today_card);
  const cards = packCardsOf(packRow, pack.ratingBasis);
  return {
    ...playerJson(row),
    /** The line this pack files him in, and whether the pack overrides his own. */
    position_group: isLine(line) ? line : null,
    position_group_override: isLine(row.line_override) ? row.line_override : null,
    today_card: row.today_card,
    /** The cards this pack can deal for him: one, or his current and his prime form. */
    cards: cards.map((card) => ({ version: card.version, rating: card.rating, band: deckBandOf(card.rating) })),
    problems: packCardProblems(packRow, pack.ratingBasis),
  };
}

function packJson(pack: Auction2Pack) {
  return {
    id: pack.id, slug: pack.slug, title: pack.title, rating_basis: pack.ratingBasis, status: pack.status,
    in_ranked_rotation: pack.inRankedRotation, sort_order: pack.sortOrder,
    audience_countries: pack.audienceCountries, audience_languages: pack.audienceLanguages,
  };
}

type Db = typeof sql;

async function loadCards(packId: string, db: Db = sql): Promise<CardRow[]> {
  return db<CardRow[]>`
    SELECT ${playerColumns}, c.position_group AS line_override, c.today_card
    FROM auction_pack_cards c
    JOIN football_players fp ON fp.id = c.football_player_id
    ${playerJoins}
    WHERE c.pack_id = ${packId}
    ORDER BY fp.name, fp.id
  `;
}

/** The cards of every pack in one query: the list must not cost a query per pack. */
async function loadAllCards(): Promise<Map<string, CardRow[]>> {
  const rows = await sql<(CardRow & { pack_id: string })[]>`
    SELECT c.pack_id, ${playerColumns}, c.position_group AS line_override, c.today_card
    FROM auction_pack_cards c
    JOIN football_players fp ON fp.id = c.football_player_id
    ${playerJoins}
    ORDER BY fp.name, fp.id
  `;
  const byPack = new Map<string, CardRow[]>();
  for (const row of rows) {
    const list = byPack.get(row.pack_id);
    if (list) list.push(row); else byPack.set(row.pack_id, [row]);
  }
  return byPack;
}

/**
 * One writer per pack at a time. Every write that can change what a pack is
 * able to deal reads the pack, checks it and writes inside this lock, so two
 * editors cannot each take "the last spare keeper" out of a ranked pack.
 */
async function withPackLock<T>(packId: string, work: (tx: Db, pack: Auction2Pack) => Promise<T>): Promise<T> {
  const result = await sql.begin(async (handle) => {
    // postgres.js types a transaction through Omit<Sql, …>, which drops the call signature.
    const tx = handle as unknown as Db;
    const rows = await tx<PackRow[]>`
      SELECT id, slug, title, rating_basis, status, in_ranked_rotation, sort_order,
             to_jsonb(auction_packs) -> 'audience_countries' AS audience_countries,
             to_jsonb(auction_packs) -> 'audience_languages' AS audience_languages
      FROM auction_packs WHERE id = ${packId} FOR UPDATE
    `;
    if (!rows[0]) throw new NotFoundError('Pack not found');
    return work(tx, toPack(rows[0]));
  });
  return result as T;
}

interface PackRow {
  id: string; slug: string; title: unknown; rating_basis: string; status: string; in_ranked_rotation: boolean; sort_order: number;
  audience_countries?: unknown; audience_languages?: unknown;
}
const toPack = (row: PackRow): Auction2Pack => ({
  id: row.id,
  slug: row.slug,
  title: (row.title && typeof row.title === 'object' ? row.title : {}) as Record<string, string>,
  ratingBasis: row.rating_basis as Auction2Pack['ratingBasis'],
  status: row.status as Auction2Pack['status'],
  inRankedRotation: row.in_ranked_rotation,
  sortOrder: row.sort_order,
  audienceCountries: audienceCodes(row.audience_countries, 'upper'),
  audienceLanguages: audienceCodes(row.audience_languages, 'lower'),
});

/** What a pack can put up today, and what a match's deck would find in it. */
function packStats(pack: Auction2Pack, rows: readonly CardRow[]) {
  const packRows = rows.map((row) => asPackRow(row, row.line_override ?? row.own_line, row.today_card));
  const pool = buildPackPool(packRows, pack.ratingBasis);
  const problems: Record<string, number> = {};
  let ready = 0;
  for (const row of packRows) {
    const found = packCardProblems(row, pack.ratingBasis);
    if (found.length === 0) ready++;
    for (const problem of found) problems[problem] = (problems[problem] ?? 0) + 1;
  }
  const bands = Object.fromEntries(POSITION_GROUPS.map((position) => {
    const count = Object.fromEntries(AUCTION2_DECK_BANDS.map((entry) => [entry.band, 0])) as Record<Auction2DeckBand, number>;
    for (const card of pool[position] ?? []) count[deckBandOf(card.rating)]++;
    return [position, count];
  })) as Record<PositionGroup, Record<Auction2DeckBand, number>>;
  return {
    total: rows.length,
    ready,
    problems,
    counts: packCounts(pool),
    minimum: AUCTION2_PACK_MINIMUM,
    shortfall: packShortfall(pool),
    playable: isPackPlayable(pool),
    /** Ready cards per line and rating band, next to what one match's deck takes from each. */
    bands,
    deck: Object.fromEntries(POSITION_GROUPS.map((position) => [position, deckQuota(AUCTION2_DECK_SIZE[position])])),
  };
}

/** A pack ranked matches may draw must be able to fill four squads with cards that can be dealt. */
function assertPlayableIfRanked(pack: Auction2Pack, rows: readonly CardRow[]): void {
  if (pack.status !== 'active' || !pack.inRankedRotation) return;
  const stats = packStats(pack, rows);
  if (!stats.playable) {
    throw new ConflictError('This pack does not have enough ready cards for a ranked match', {
      counts: stats.counts, minimum: stats.minimum, shortfall: stats.shortfall,
    });
  }
}

async function requirePack(id: string): Promise<Auction2Pack> {
  const pack = await auction2ContentRepo.getPack(id);
  if (!pack) throw new NotFoundError('Pack not found');
  return pack;
}

interface PackManagerRow { pack_id: string; id: string; name: string; style: string; image_url: string | null; active: boolean }

/** The managers each pack holds, rested ones included. An environment the pack-managers migration has not reached has none. */
async function loadPackManagers(packId?: string): Promise<Map<string, PackManagerRow[]>> {
  const byPack = new Map<string, PackManagerRow[]>();
  try {
    const rows = await sql<PackManagerRow[]>`
      SELECT pm.pack_id, m.id, m.name, m.style, m.image_url, m.active
      FROM auction_pack_managers pm
      JOIN auction2_managers m ON m.id = pm.manager_id
      ${packId ? sql`WHERE pm.pack_id = ${packId}` : sql``}
      ORDER BY m.name
    `;
    for (const row of rows) {
      const list = byPack.get(row.pack_id);
      if (list) list.push(row); else byPack.set(row.pack_id, [row]);
    }
  } catch (error) {
    if ((error as { code?: string }).code !== '42P01') throw error;
  }
  return byPack;
}

/** A match puts managers up only when its pack has one for every seat; a rested one, or one whose style the rules no longer know, does not count. */
function managerStats(rows: readonly PackManagerRow[]) {
  const ready = rows.filter((row) => row.active && isAuction2ManagerStyle(row.style)).length;
  return { total: rows.length, ready, needed: AUCTION2_SEAT_COUNT, in_play: ready >= AUCTION2_SEAT_COUNT };
}

async function packResponse(pack: Auction2Pack) {
  const [rows, managers] = await Promise.all([loadCards(pack.id), loadPackManagers(pack.id)]);
  const own = managers.get(pack.id) ?? [];
  return {
    ...packJson(pack),
    stats: packStats(pack, rows),
    manager_stats: managerStats(own),
    cards: rows.map((row) => cardJson(row, pack)),
    managers: own.map((row) => ({
      id: row.id, name: row.name, style: isAuction2ManagerStyle(row.style) ? row.style : null, image_url: row.image_url, active: row.active,
    })),
  };
}

/** In SQL, what `packCardProblems` checks on the footballer himself: a rating, a picture, and an exact position of his own line. */
const readyInSql = sql`(
  (fp.auction_prime_rating IS NOT NULL OR fp.auction_rating IS NOT NULL) AND
  ph.image_url IS NOT NULL AND fp.auction_position IS NOT NULL AND fp.auction_position = ANY(
    CASE fp.position_group
      WHEN 'GK' THEN ${[...AUCTION2_LINE_POSITIONS.GK]}::text[]
      WHEN 'DEF' THEN ${[...AUCTION2_LINE_POSITIONS.DEF]}::text[]
      WHEN 'MID' THEN ${[...AUCTION2_LINE_POSITIONS.MID]}::text[]
      WHEN 'FWD' THEN ${[...AUCTION2_LINE_POSITIONS.FWD]}::text[]
      ELSE ARRAY[]::text[]
    END
  )
)`;

export const auction2PacksAdminController = {
  async listPacks(_req: Request, res: Response): Promise<void> {
    // An environment the pack migrations have not reached has no packs (the repo answers with none) and no table to read cards from.
    const packs = await auction2ContentRepo.listPacks();
    const [cards, managers] = packs.length > 0
      ? await Promise.all([loadAllCards(), loadPackManagers()])
      : [new Map<string, CardRow[]>(), new Map<string, PackManagerRow[]>()];
    res.json({
      data: packs.map((pack) => ({
        ...packJson(pack),
        stats: packStats(pack, cards.get(pack.id) ?? []),
        manager_stats: managerStats(managers.get(pack.id) ?? []),
      })),
      bands: AUCTION2_DECK_BANDS.map((entry) => ({ band: entry.band, from: entry.from })),
      positions: AUCTION2_POSITIONS,
      rating: { min: AUCTION2_RATING_MIN, max: AUCTION2_RATING_MAX },
    });
  },

  async getPack(req: Request, res: Response): Promise<void> {
    const { id } = req.validated.params as { id: string };
    res.json(await packResponse(await requirePack(id)));
  },

  async createPack(req: Request, res: Response): Promise<void> {
    const body = req.validated.body as z.infer<typeof createAuction2PackSchema>;
    const [row] = await sql<{ id: string }[]>`
      INSERT INTO auction_packs (slug, title, rating_basis, status, in_ranked_rotation, sort_order)
      VALUES (${body.slug}, ${sql.json(body.title)}, ${body.rating_basis}, 'draft', false, 0)
      ON CONFLICT (slug) DO NOTHING
      RETURNING id
    `;
    if (!row) throw new ConflictError('A pack with this slug already exists');
    auction2ContentService.clearCache();
    res.status(201).json(await packResponse(await requirePack(row.id)));
  },

  async updatePack(req: Request, res: Response): Promise<void> {
    const { id } = req.validated.params as { id: string };
    const body = req.validated.body as z.infer<typeof updateAuction2PackSchema>;
    await withPackLock(id, async (tx, current) => {
      const next: Auction2Pack = {
        ...current,
        title: body.title ?? current.title,
        ratingBasis: body.rating_basis ?? current.ratingBasis,
        status: body.status ?? current.status,
        inRankedRotation: body.in_ranked_rotation ?? current.inRankedRotation,
        sortOrder: body.sort_order ?? current.sortOrder,
        audienceCountries: body.audience_countries ? [...new Set(body.audience_countries)] : current.audienceCountries,
        audienceLanguages: body.audience_languages ? [...new Set(body.audience_languages)] : current.audienceLanguages,
      };
      assertPlayableIfRanked(next, await loadCards(id, tx));
      await tx`
        UPDATE auction_packs
        SET title = ${tx.json(next.title)}, rating_basis = ${next.ratingBasis}, status = ${next.status},
            in_ranked_rotation = ${next.inRankedRotation}, sort_order = ${next.sortOrder}
        WHERE id = ${id}
      `;
      // Written only when asked for: a database that does not have the audience columns yet still takes every other edit.
      if (body.audience_countries || body.audience_languages) {
        await tx`
          UPDATE auction_packs
          SET audience_countries = ${[...next.audienceCountries]}::text[], audience_languages = ${[...next.audienceLanguages]}::text[]
          WHERE id = ${id}
        `;
      }
    });
    auction2ContentService.clearCache();
    res.json(await packResponse(await requirePack(id)));
  },

  /** Sets who the pack's managers are. A manager is made, styled and rested on the managers page; here he is only put in or taken out. */
  async setManagers(req: Request, res: Response): Promise<void> {
    const { id } = req.validated.params as { id: string };
    const body = req.validated.body as z.infer<typeof setAuction2PackManagersSchema>;
    const ids = [...new Set(body.manager_ids)];
    await withPackLock(id, async (tx) => {
      if (ids.length > 0) {
        const found = await tx<{ id: string }[]>`SELECT id FROM auction2_managers WHERE id = ANY(${ids}::uuid[])`;
        if (found.length !== ids.length) throw new BadRequestError('One of these managers does not exist');
      }
      await tx`DELETE FROM auction_pack_managers WHERE pack_id = ${id} AND NOT (manager_id = ANY(${ids}::uuid[]))`;
      if (ids.length > 0) {
        await tx`
          INSERT INTO auction_pack_managers (pack_id, manager_id)
          SELECT ${id}::uuid, manager_id FROM unnest(${ids}::uuid[]) AS manager_id
          ON CONFLICT DO NOTHING
        `;
      }
    });
    auction2ContentService.clearCache();
    res.json(await packResponse(await requirePack(id)));
  },

  async addCards(req: Request, res: Response): Promise<void> {
    const { id } = req.validated.params as { id: string };
    const body = req.validated.body as z.infer<typeof addAuction2PackCardsSchema>;
    const ids = [...new Set(body.player_ids)];
    await withPackLock(id, async (tx) => {
      const known = await tx<{ id: string }[]>`SELECT id FROM football_players WHERE id = ANY(${ids}::uuid[])`;
      if (known.length !== ids.length) throw new NotFoundError('Some of these footballers do not exist');
      await tx`
        INSERT INTO auction_pack_cards ${tx(ids.map((playerId) => ({ pack_id: id, football_player_id: playerId })))}
        ON CONFLICT (pack_id, football_player_id) DO NOTHING
      `;
    });
    auction2ContentService.clearCache();
    res.json(await packResponse(await requirePack(id)));
  },

  async updateCard(req: Request, res: Response): Promise<void> {
    const { id, playerId } = req.validated.params as { id: string; playerId: string };
    const body = req.validated.body as z.infer<typeof updateAuction2PackCardSchema>;
    await withPackLock(id, async (tx, pack) => {
      const rows = await loadCards(id, tx);
      const card = rows.find((row) => row.id === playerId);
      if (!card) throw new NotFoundError('This footballer is not in the pack');
      const next: CardRow = {
        ...card,
        line_override: body.position_group === undefined ? card.line_override : body.position_group,
        today_card: body.today_card ?? card.today_card,
      };
      assertPlayableIfRanked(pack, rows.map((row) => (row.id === playerId ? next : row)));
      await tx`
        UPDATE auction_pack_cards SET position_group = ${next.line_override}, today_card = ${next.today_card}
        WHERE pack_id = ${id} AND football_player_id = ${playerId}
      `;
    });
    auction2ContentService.clearCache();
    res.json(await packResponse(await requirePack(id)));
  },

  async removeCard(req: Request, res: Response): Promise<void> {
    const { id, playerId } = req.validated.params as { id: string; playerId: string };
    await withPackLock(id, async (tx, pack) => {
      const rows = await loadCards(id, tx);
      if (!rows.some((row) => row.id === playerId)) throw new NotFoundError('This footballer is not in the pack');
      assertPlayableIfRanked(pack, rows.filter((row) => row.id !== playerId));
      await tx`DELETE FROM auction_pack_cards WHERE pack_id = ${id} AND football_player_id = ${playerId}`;
    });
    auction2ContentService.clearCache();
    res.json(await packResponse(await requirePack(id)));
  },

  /** Footballers a pack can be built from: everyone with a rating, and what each still needs to become a card. */
  async listPlayers(req: Request, res: Response): Promise<void> {
    const query = req.validated.query as z.infer<typeof listAuction2PackPlayersQuerySchema>;
    const rows = await sql<PlayerRow[]>`
      SELECT ${playerColumns},
             (SELECT array_agg(p.slug ORDER BY p.slug) FROM auction_pack_cards c JOIN auction_packs p ON p.id = c.pack_id
              WHERE c.football_player_id = fp.id) AS packs,
             count(*) OVER ()::text AS total
      FROM football_players fp
      ${playerJoins}
      WHERE fp.position_group IN ('GK', 'DEF', 'MID', 'FWD')
        ${query.unrated === 'true' && query.search ? sql`` : sql`AND (fp.auction_prime_rating IS NOT NULL OR fp.auction_rating IS NOT NULL)`}
        ${query.search ? sql`AND fp.name ILIKE ${`%${query.search.replace(/[\\%_]/g, '\\$&')}%`}` : sql``}
        ${query.position_group ? sql`AND fp.position_group = ${query.position_group}` : sql``}
        ${query.not_in_pack ? sql`AND NOT EXISTS (
          SELECT 1 FROM auction_pack_cards c WHERE c.pack_id = ${query.not_in_pack} AND c.football_player_id = fp.id
        )` : sql``}
        ${query.ready === undefined ? sql`` : query.ready === 'true' ? sql`AND ${readyInSql}` : sql`AND NOT ${readyInSql}`}
      ORDER BY GREATEST(COALESCE(fp.auction_prime_rating, 0), COALESCE(fp.auction_rating, 0)) DESC, fp.name, fp.id
      LIMIT ${query.limit} OFFSET ${(query.page - 1) * query.limit}
    `;
    const total = rows[0]?.total ? Number(rows[0].total) : 0;
    res.json({
      data: rows.map((row) => ({ ...playerJson(row), packs: row.packs ?? [] })),
      page: query.page,
      limit: query.limit,
      total,
      total_pages: Math.max(1, Math.ceil(total / query.limit)),
    });
  },

  /**
   * Deals this pack as one match would be dealt it. Works on a draft pack too:
   * that is how a pack is looked at before it goes into rotation.
   */
  async simulatePack(req: Request, res: Response): Promise<void> {
    const { id } = req.validated.params as { id: string };
    const body = req.validated.body as z.infer<typeof simulateAuction2PackSchema>;
    const pack = await requirePack(id);
    const rows = await loadCards(id);
    const seed = body.seed ?? randomUUID();
    const stats = packStats(pack, rows);
    const lines = simulatePackDeal(
      rows.map((row) => asPackRow(row, row.line_override ?? row.own_line, row.today_card)),
      pack.ratingBasis,
      seed
    );
    // The pack's managers come up last, in an order of the match's own; a pack with fewer than one a seat plays without them.
    const managers = await auction2ContentRepo.listManagers(id);
    res.json({
      seed,
      pack: packJson(pack),
      playable: stats.playable,
      shortfall: stats.shortfall,
      lines: Object.fromEntries(POSITION_GROUPS.map((position) => [position, {
        ready: stats.counts[position],
        quota: deckQuota(lines[position].length),
        cards: lines[position].map((card) => ({
          id: card.id,
          name: card.name,
          image_url: card.imageUrl ?? null,
          nationality: card.nationality ?? null,
          current_club: card.currentClub ?? null,
          position: card.position ?? null,
          alt_positions: card.altPositions ?? [],
          rating: card.rating ?? null,
          version: card.version ?? null,
          band: deckBandOf(card.rating),
        })),
      }])),
      managers: {
        needed: AUCTION2_SEAT_COUNT,
        in_play: managers.length >= AUCTION2_SEAT_COUNT,
        cards: dealOrder(managers, `${seed}|MGR`).map((manager) => ({
          id: manager.id, name: manager.name, style: manager.style, image_url: manager.imageUrl ?? null,
        })),
      },
    });
  },

  /** A footballer who is not in the database yet. Nothing a match can see changes until he is given a card's details and put in a pack. */
  async createPlayer(req: Request, res: Response): Promise<void> {
    const body = req.validated.body as z.infer<typeof createAuction2PackPlayerSchema>;
    const created = await sql.begin(async (handle) => {
      const tx = handle as unknown as Db;
      // One creation per name at a time: two editors adding the same man at once must not both be told he is new.
      // The key is lowered by the database, as the check below lowers the name: the two must agree on what the same name is.
      await tx`SELECT pg_advisory_xact_lock(hashtext('auction2-new-player:' || lower(${body.name})))`;
      if (!body.allow_same_name) {
        const same = await tx<{ id: string; name: string; position_group: string | null; current_club: string | null; date_of_birth: Date | string | null }[]>`
          SELECT id, name, position_group, current_club, date_of_birth FROM football_players
          WHERE lower(name) = lower(${body.name}) ORDER BY id LIMIT 5
        `;
        if (same.length > 0) {
          throw new ConflictError('A footballer with this name is already in the database', {
            same_name: same.map((row) => ({
              id: row.id, name: row.name, position_group: row.position_group, current_club: row.current_club,
              birth_year: row.date_of_birth ? new Date(row.date_of_birth).getUTCFullYear() : null,
            })),
          });
        }
      }
      const [row] = await tx<{ id: string }[]>`
        INSERT INTO football_players (name, position_group, nationality, current_club, date_of_birth, active_status, data_quality_status, source_payload)
        VALUES (
          ${body.name}, ${body.position_group}, ${body.nationality}, ${body.retired ? null : body.current_club}, ${body.date_of_birth},
          ${body.retired ? 'legend' : 'unknown'}, 'pending', ${tx.json({ source: 'hq-auction', created_by: req.user?.id ?? null })}
        )
        RETURNING id
      `;
      return row;
    });
    const [saved] = await sql<PlayerRow[]>`SELECT ${playerColumns} FROM football_players fp ${playerJoins} WHERE fp.id = ${created.id}`;
    res.status(201).json({ ...playerJson(saved), packs: [] });
  },

  /**
   * Stores a picture for a footballer and answers with its address. It becomes his card picture only when the
   * editor saves it with its credit (who took it, under which licence), through the footballer's own update.
   */
  async uploadPlayerPhoto(req: Request, res: Response): Promise<void> {
    const { id } = req.validated.params as { id: string };
    const { image_base64: encoded } = req.validated.body as z.infer<typeof uploadAuction2PlayerPhotoSchema>;
    const [player] = await sql<{ id: string }[]>`SELECT id FROM football_players WHERE id = ${id}`;
    if (!player) throw new NotFoundError('Footballer not found');
    // The whole picture is checked, not the square cut from it: a second person may stand outside the square.
    const original = Buffer.from(encoded, 'base64');
    await assertOneFace(original);
    if (!config.SUPABASE_URL || !config.SUPABASE_SERVICE_ROLE_KEY) throw new ExternalServiceError('Picture storage is not configured');

    let picture: Buffer;
    try {
      picture = await frameAuction2CardPhoto(original);
    } catch {
      throw new BadRequestError('This file is not a picture that can be read');
    }

    // A new address for every upload: the old picture may be cached for a year.
    const path = `auction2/players/${id}-${randomUUID().slice(0, 8)}.webp`;
    const base = config.SUPABASE_URL.replace(/\/$/, '');
    const response = await fetch(`${base}/storage/v1/object/imgs/${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.SUPABASE_SERVICE_ROLE_KEY}`,
        apikey: config.SUPABASE_SERVICE_ROLE_KEY,
        'Content-Type': 'image/webp',
        'cache-control': 'max-age=31536000',
      },
      body: new Uint8Array(picture),
    });
    if (!response.ok) throw new ExternalServiceError('The picture could not be stored', { status: response.status });
    res.status(201).json({ image_url: `${base}/storage/v1/object/public/imgs/${path}` });
  },

  async updatePlayer(req: Request, res: Response): Promise<void> {
    const { id } = req.validated.params as { id: string };
    const body = req.validated.body as z.infer<typeof updateAuction2PackPlayerSchema>;
    if (body.photo) {
      // Before the transaction: no row may stay locked while a picture is fetched. A picture he already has is not checked again.
      const [now] = await sql<{ photo_url: string | null }[]>`
        SELECT ph.image_url AS photo_url FROM football_players fp ${playerJoins} WHERE fp.id = ${id}
      `;
      if (!now) throw new NotFoundError('Footballer not found');
      if (now.photo_url !== body.photo.image_url) await assertOneFaceAt(body.photo.image_url);
    }
    await sql.begin(async (handle) => {
      const tx = handle as unknown as Db;
      // The ranked packs that hold him, then the footballer: always in this order, packs by id, so two editors cannot deadlock.
      const ranked = await tx<PackRow[]>`
        SELECT p.id, p.slug, p.title, p.rating_basis, p.status, p.in_ranked_rotation, p.sort_order
        FROM auction_packs p
        WHERE p.status = 'active' AND p.in_ranked_rotation
          AND EXISTS (SELECT 1 FROM auction_pack_cards c WHERE c.pack_id = p.id AND c.football_player_id = ${id})
        ORDER BY p.id
        FOR UPDATE OF p
      `;
      const [current] = await tx<PlayerRow[]>`
        SELECT ${playerColumns} FROM football_players fp ${playerJoins} WHERE fp.id = ${id} FOR UPDATE OF fp
      `;
      if (!current) throw new NotFoundError('Footballer not found');

      // Only what the editor sent is written: a photo saved next to someone else's position change must not undo it.
      const changes: Record<string, unknown> = {};
      const next: PlayerRow = { ...current };
      if (body.position !== undefined || body.alt_positions !== undefined) {
        const position = body.position === undefined ? (isPosition(current.position) ? current.position : null) : body.position;
        // "Also plays" means something only next to a main position, and never repeats it.
        const alternates = position === null
          ? []
          : [...new Set(body.alt_positions ?? (current.alt_positions ?? []).filter(isPosition))].filter((alt) => alt !== position);
        changes.auction_position = position;
        changes.auction_alt_positions = alternates;
        next.position = position;
        next.alt_positions = alternates;
      }
      if (body.player_type !== undefined || body.position !== undefined) {
        const position = isPosition(next.position) ? next.position : null;
        const had = isAuction2PlayerType(current.player_type) ? current.player_type : null;
        if (body.player_type && !typeFitsPosition(body.player_type, position)) throw new BadRequestError('That type does not fit his position');
        // A type goes with the position it was given for: moved elsewhere, he is all-round until somebody says otherwise.
        const playerType = body.player_type !== undefined ? body.player_type : had && typeFitsPosition(had, position) ? had : null;
        changes.auction_player_type = playerType;
        next.player_type = playerType;
      }
      if (body.prime_rating !== undefined) {
        changes.auction_prime_rating = body.prime_rating;
        changes.auction_prime_rating_source = 'manual';
        next.prime = body.prime_rating;
      }
      if (body.today_rating !== undefined) {
        changes.auction_rating = body.today_rating;
        changes.auction_rating_source = 'manual';
        next.today = body.today_rating;
      }
      if (body.photo !== undefined) next.photo_url = body.photo?.image_url ?? null;

      // Taking a picture, a position or a rating away takes his card out of every pack: a ranked pack must survive it.
      for (const row of ranked) {
        const rows = await loadCards(row.id, tx);
        assertPlayableIfRanked(toPack(row), rows.map((card) => (card.id === id ? { ...card, ...next } : card)));
      }

      if (Object.keys(changes).length > 0) {
        await tx`UPDATE football_players SET ${tx(changes)} WHERE id = ${id}`;
      }
      if (body.photo === null) {
        await tx`DELETE FROM auction2_player_photos WHERE football_player_id = ${id}`;
      } else if (body.photo) {
        await tx`
          INSERT INTO auction2_player_photos (football_player_id, image_url, source_url, author, licence, licence_url)
          VALUES (${id}, ${body.photo.image_url}, ${body.photo.source_url}, ${body.photo.author}, ${body.photo.licence}, ${body.photo.licence_url})
          ON CONFLICT (football_player_id) DO UPDATE
          SET image_url = EXCLUDED.image_url, source_url = EXCLUDED.source_url, author = EXCLUDED.author,
              licence = EXCLUDED.licence, licence_url = EXCLUDED.licence_url
        `;
      }
    });
    auction2ContentService.clearCache();
    const [saved] = await sql<PlayerRow[]>`SELECT ${playerColumns} FROM football_players fp ${playerJoins} WHERE fp.id = ${id}`;
    res.json(playerJson(saved));
  },
};
