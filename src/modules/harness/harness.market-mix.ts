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
import { harnessRepo } from './harness.repo.js';

// HQ: what each country is shown more or less of in Kick Off, and what that does to a match before anybody plays it.

const GAME = 'zone_match';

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
    const [catalog, definitions, rows, homes, players] = await Promise.all([
      zoneCategoryCatalog.get(), marketsService.list(), marketMixRepo.list(GAME), harnessRepo.categoryMarkets(),
      playersByCountry().catch((err: unknown) => {
        countFailedAt = Date.now();
        logger.warn({ err }, 'Players per country could not be counted; shown as 0 for a while');
        return new Map<string, number>();
      }),
    ]);
    const home = new Map(homes.map((h) => [h.category_id, h.market]));
    const categories = catalog.categories.map((c) => ({
      id: c.id, name: (c.name.en ?? c.id).trim(), home: home.get(c.id) ?? null, questions: c.questions,
      worldCup: c.id === catalog.merged?.into ? ('card' as const) : catalog.merged?.ids.includes(c.id) ? ('part' as const) : null,
    }));
    const named = new Set(definitions.flatMap((m) => m.countries));
    const markets = [
      ...definitions.map((m) => ({ code: m.code, name: m.name, countries: m.countries, players: m.countries.reduce((n, c) => n + (players.get(c) ?? 0), 0) })),
    ].sort((a, b) => b.players - a.players || a.name.localeCompare(b.name));
    markets.push({ code: OTHER_MARKET, name: 'Everywhere else', countries: [], players: [...players].reduce((n, [c, count]) => n + (named.has(c) ? 0 : count), 0) });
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
    const me = await hqService.actingMember(userId);
    if (me.kind !== 'human' || me.status !== 'active') throw new AuthorizationError('Only active team members can change what a country sees.');
    const [definitions, catalog] = await Promise.all([marketsService.list(), zoneCategoryCatalog.get()]);
    const market = body.market === OTHER_MARKET ? 'Everywhere else' : definitions.find((m) => m.code === body.market)?.name;
    if (!market) throw new ValidationError('Unknown market', { field: 'market' });
    const names = new Map(catalog.categories.map((c) => [c.id, (c.name.en ?? c.id).trim()]));
    const keys = [...new Set(body.categoryIds)];
    // A category Kick Off has lost since can still be set back to normal.
    if (body.level !== 'normal' && keys.some((id) => !names.has(id))) throw new ValidationError('Kick Off does not have that category', { field: 'categoryIds' });
    await marketMixRepo.set({ market: body.market, game: GAME, scope: 'category', keys, level: body.level, by: me.name });
    marketMixService.forget();
    const what = keys.length === 1 ? (names.get(keys[0]) ?? 'a category') : `${keys.length} categories`;
    const said = { never: 'never', less: 'less often', normal: 'as often as anywhere', more: 'more often', most: 'much more often' }[body.level];
    await harnessRepo.note('steering', `${me.name} set Kick Off for ${market}: ${what} ${said}`).catch(() => undefined);
    return this.view();
  },
};
