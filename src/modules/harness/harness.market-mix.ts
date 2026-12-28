import { z } from 'zod';
import { AuthorizationError, ValidationError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { ttlCache } from '../hq/hq.cache.js';
import { sql } from '../../db/index.js';
import { hqService } from '../hq/index.js';
import { MIX_LEVELS, MIX_WEIGHTS, OTHER_MARKET, chancesOf, marketMixRepo, marketMixService, marketsService, weightsFor, type MixLevel } from '../markets/index.js';
import { ZONE_DRAFT_POOL } from '../room/games/zone-match/zone-match.engine.js';
import { zoneCategoryCatalog } from '../room/games/zone-match/zone-match.categories.js';
import { alwaysOffered, MERGED_PARTS } from '../room/games/zone-match/zone-match.room.js';
import { dailyChallengesService } from '../daily-challenges/daily-challenges.service.js';
import { lobbiesService } from '../lobbies/lobbies.service.js';
import { harnessRepo } from './harness.repo.js';

// HQ: what each country is shown more or less of, and for Kick Off what that does to a match before anybody plays it.

const GAME = 'zone_match';

/** A category as one game has it. `only`: nobody outside its home market is offered it. */
export interface SteeredCategory { id: string; name: string; home: string | null; only: boolean; questions: number; worldCup: 'card' | 'part' | null }
interface Steered {
  /** Its name in market_mix. */
  mix: string;
  /** As a sentence names it. */
  said: string;
  categories: () => Promise<SteeredCategory[]>;
}

interface BankRow { id: string; name: string; market: string | null; market_only: boolean; is_active: boolean; featured: boolean; types: Record<string, number> }
const bankCache = ttlCache<string, BankRow[]>(300_000);
/** Every category of the question bank with how many playable questions of each type it has. */
const bank = () => bankCache.get('all', async () => [...await sql<BankRow[]>`
  SELECT c.id, trim(coalesce(c.name ->> 'en', c.slug)) AS name, c.market, c.market_only, c.is_active, EXISTS (SELECT 1 FROM featured_categories f WHERE f.category_id = c.id) AS featured, q.types
    FROM categories c
    JOIN (SELECT category_id, jsonb_object_agg(type, n) AS types
            FROM (SELECT category_id, type, count(*)::int AS n FROM questions WHERE status = 'published' AND visibility = 'public' AND ranked_eligible GROUP BY 1, 2) t
           GROUP BY 1) q ON q.category_id = c.id`]);
/** Pure: the bank as one game draws from it: `count` says how many questions of a category it can ask; none: the game does not have it. */
export function drawnFrom(rows: readonly BankRow[], count: (row: BankRow) => number): SteeredCategory[] {
  return rows.flatMap((r) => {
    const questions = count(r);
    return questions > 0 ? [{ id: r.id, name: r.name, home: r.market, only: r.market_only, questions, worldCup: null }] : [];
  });
}
const some = (row: BankRow, types: readonly string[]) => types.reduce((n, type) => n + (row.types[type] ?? 0), 0);

async function kickOffCategories(): Promise<SteeredCategory[]> {
  const [catalog, homes] = await Promise.all([zoneCategoryCatalog.get(), harnessRepo.categoryMarkets()]);
  const home = new Map(homes.map((h) => [h.category_id, h.market]));
  return catalog.categories.map((c) => ({
    id: c.id, name: (c.name.en ?? c.id).trim(), home: home.get(c.id) ?? null, only: false, questions: c.questions,
    worldCup: c.id === catalog.merged?.into ? ('card' as const) : catalog.merged?.ids.includes(c.id) ? ('part' as const) : null,
  }));
}

const offered = async (types: readonly string[]): Promise<SteeredCategory[]> => {
  const [rows, ids] = await Promise.all([bank(), lobbiesService.listOfferedCategoryIds()]);
  return drawnFrom(rows, (r) => (ids.includes(r.id) ? some(r, types) : 0));
};
/** Party Quiz alone: of the three old quiz games the one that asks nothing but questions with four answers. */
export const partyQuizCategories = (): Promise<SteeredCategory[]> => offered(['mcq_single']);

/** The games a country's levels work in, by their key in HQ. The three old quiz games share one set of levels. */
export const STEERED: Readonly<Record<string, Steered>> = {
  'zone-match': { mix: GAME, said: 'Kick Off', categories: kickOffCategories },
  quiz: {
    mix: 'quiz', said: 'the old Kickoff, Friendly and Party Quiz',
    categories: () => offered(['mcq_single', 'put_in_order', 'clue_chain']),
  },
  'free-kicks': { mix: 'free_kicks', said: 'Free Kicks', categories: async () => drawnFrom(await bank(), (r) => some(r, ['mcq_single'])) },
  'daily-challenges': {
    mix: 'daily_challenges', said: 'the daily challenges',
    categories: async () => {
      const [rows, drawn] = await Promise.all([bank(), dailyChallengesService.drawnQuestionTypes()]);
      return drawnFrom(rows, (r) => (!r.is_active || r.market_only || r.featured ? 0
        : some(r, [...new Set(drawn.filter((d) => d.categoryIds.length === 0 || d.categoryIds.includes(r.id)).map((d) => d.type))])));
    },
  },
};

export const EVERYWHERE_ELSE = 'Everywhere else';
/** The market's name, 'other' included; null when there is no such market. */
export async function marketName(code: string): Promise<string | null> {
  return code === OTHER_MARKET ? EVERYWHERE_ELSE : ((await marketsService.list()).find((m) => m.code === code)?.name ?? null);
}

/** Sets one level for some categories of a game in one country. Only for people on the team. */
export async function setLevels(at: { market: string; game: string; keys: string[]; level: MixLevel; field?: string }, userId: string | null | undefined): Promise<void> {
  const me = await hqService.actingMember(userId);
  if (me.kind !== 'human' || me.status !== 'active') throw new AuthorizationError('Only active team members can change what a country sees.');
  const steered = STEERED[at.game];
  if (!steered) throw new ValidationError('What this game shows cannot be set per country', { field: 'game' });
  const [market, categories] = await Promise.all([marketName(at.market), steered.categories()]);
  if (!market) throw new ValidationError('Unknown market', { field: 'market' });
  const names = new Map(categories.map((c) => [c.id, c.name]));
  const keys = [...new Set(at.keys)];
  // A category the game has lost since can still be set back to normal.
  if (at.level !== 'normal' && keys.some((id) => !names.has(id)))
    throw new ValidationError(at.game === 'zone-match' ? 'Kick Off does not have that category' : 'This game does not have that category', { field: at.field ?? 'keys' });
  await marketMixRepo.set({ market: at.market, game: steered.mix, scope: 'category', keys, level: at.level, by: me.name });
  marketMixService.forget();
  const what = keys.length === 1 ? (names.get(keys[0]) ?? 'a category') : `${keys.length} categories`;
  const said = { never: 'never', less: 'less often', normal: 'as often as anywhere', more: 'more often', most: 'much more often' }[at.level];
  await harnessRepo.note('steering', `${me.name} set ${steered.said} for ${market}: ${what} ${said}`).catch(() => undefined);
}

export const setMarketMixBodySchema = z.object({
  market: z.string().regex(/^[a-z]{2,8}$/),
  categoryIds: z.array(z.string().uuid()).min(1).max(200),
  level: z.enum(MIX_LEVELS),
});
export type SetMarketMixBody = z.infer<typeof setMarketMixBodySchema>;

export interface MarketMixView {
  at: string;
  markets: Array<{ code: string; name: string; countries: string[]; /** People who played Kick Off in the last seven days. */ players: number }>;
  /** `worldCup`: 'card' is the one World Cup card, 'part' a category whose questions it can bring. */
  categories: Array<{ id: string; name: string; home: string | null; questions: number; worldCup: 'card' | 'part' | null }>;
  set: Array<{ market: string; categoryId: string; level: Exclude<MixLevel, 'normal'>; by: string | null; at: string }>;
  /** Per market and category, how often (0–1) a match between two of its players offers it. */
  chance: Record<string, Record<string, number>>;
  /** Categories on one ban screen. */
  offered: number;
}

const playersCache = ttlCache<string, Map<string, number>>(3_600_000);
/** The count reads a week of matches: after one that failed, a while without. */
const COUNT_AGAIN_MS = 5 * 60_000;
let countFailedAt = 0;

/** People (not computer players) in Kick Off in the last seven days, per country. */
async function playersByCountry(): Promise<Map<string, number>> {
  if (Date.now() - countFailedAt < COUNT_AGAIN_MS) return new Map();
  return playersCache.get(GAME, async () => {
    const rows = await sql<Array<{ country: string | null; n: number }>>`
      SELECT upper(u.country) AS country, count(DISTINCT s.user_id)::int AS n
      FROM room_matches m JOIN room_seats s ON s.match_id = m.id JOIN users u ON u.id = s.user_id
      WHERE m.game = ${GAME} AND m.started_at > now() - interval '7 days' AND u.is_ai = false
      GROUP BY 1`;
    return new Map(rows.map((r) => [r.country ?? '', r.n]));
  });
}

/** Pure: how often each category is offered to two players of one market. */
export function chancesFor(categories: ReadonlyArray<Pick<MarketMixView['categories'][number], 'id' | 'worldCup'>>, weightOf: (id: string) => number, offered = ZONE_DRAFT_POOL): Record<string, number> {
  const card = categories.find((c) => c.worldCup === 'card');
  // As dealt: the World Cup card is always there unless the market sees less of it, and brings some of its parts.
  const always = card && alwaysOffered(weightOf(card.id)) ? 1 : 0;
  const competing = categories.filter((c) => c.worldCup === null || (c === card && !always));
  const parts = categories.filter((c) => c.worldCup === 'part');
  const result: Record<string, number> = {};
  chancesOf(competing.map((c) => weightOf(c.id)), offered - always).forEach((p, i) => (result[competing[i].id] = p));
  if (card && always) result[card.id] = 1;
  chancesOf(parts.map((c) => weightOf(c.id)), MERGED_PARTS - 1).forEach((p, i) => (result[parts[i].id] = p * (card ? result[card.id] : 0)));
  return result;
}

export const marketMix = {
  async view(): Promise<MarketMixView> {
    const [all, definitions, rows, players] = await Promise.all([
      kickOffCategories(), marketsService.list(), marketMixRepo.list(GAME),
      playersByCountry().catch((err: unknown) => {
        countFailedAt = Date.now();
        logger.warn({ err }, 'Players per country could not be counted; shown as 0 for a while');
        return new Map<string, number>();
      }),
    ]);
    const categories = all.map(({ id, name, home, questions, worldCup }) => ({ id, name, home, questions, worldCup }));
    const named = new Set(definitions.flatMap((m) => m.countries));
    const markets = [
      ...definitions.map((m) => ({ code: m.code, name: m.name, countries: m.countries, players: m.countries.reduce((n, c) => n + (players.get(c) ?? 0), 0) })),
    ].sort((a, b) => b.players - a.players || a.name.localeCompare(b.name));
    markets.push({ code: OTHER_MARKET, name: EVERYWHERE_ELSE, countries: [], players: [...players].reduce((n, [c, count]) => n + (named.has(c) ? 0 : count), 0) });
    return {
      at: new Date().toISOString(),
      markets,
      categories,
      set: rows.flatMap((r) => (r.scope === 'category' && r.level in MIX_WEIGHTS && r.level !== 'normal'
        ? [{ market: r.market, categoryId: r.key, level: r.level as Exclude<MixLevel, 'normal'>, by: r.set_by, at: r.updated_at.toISOString() }] : [])),
      chance: Object.fromEntries(markets.map((m) => [m.code, chancesFor(categories, weightsFor(rows, 'category', [m.code]))])),
      offered: ZONE_DRAFT_POOL,
    };
  },

  async set(body: SetMarketMixBody, userId: string | null | undefined): Promise<MarketMixView> {
    await setLevels({ market: body.market, game: 'zone-match', keys: body.categoryIds, level: body.level, field: 'categoryIds' }, userId);
    return this.view();
  },
};
