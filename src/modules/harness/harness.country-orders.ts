import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../../core/errors.js';
import { hqService } from '../hq/index.js';
import { marketsService } from '../markets/index.js';
import { zoneCategoryCatalog } from '../room/games/zone-match/zone-match.categories.js';
import { sql } from '../../db/index.js';
import { steadyCache } from '../hq/hq.cache.js';
import { deskLevels } from './harness.local-desk-orders.js';
import { LOCAL_CATEGORY } from './harness.local-desk.pure.js';
import { placesOf, type Places } from './harness.places.js';
import { harnessRepo, splitCount } from './harness.repo.js';
import { forPlayersIn } from './harness.wishes.days.js';
import type { CreateCountryOrderBody } from './harness.schemas.js';

// HQ → Content: new questions ordered for the players of one country, or for everybody. An order is one or more ordinary
// briefs, so the same agents plan, write, check and translate it.

/** One batch from the Question Maker. */
const BRIEF_MAX = 20;
/** Names in one sentence. */
const NAMED = 12;

export interface CountryOrder {
  id: string; about: string; category: string; game: string;
  wanted: number; made: number; live: number; /** Where the `live` ones are. */ places: Places; out: number;
  status: 'planned' | 'writing' | 'done' | 'cancelled'; by: string | null; at: string;
}
export type OrderRow = Awaited<ReturnType<typeof harnessRepo.orders>>[number];
export interface OrderCategory { id: string; name: string; home: string | null; only: boolean; questions: number; fits: boolean }

/** Pure: an order cut into briefs no bigger than one batch, each of one difficulty. */
export function partsOf(count: number, difficulty: string, levels: (count: number, difficulty: string) => Array<[string, number]> = splitCount): Array<[string, number]> {
  return levels(count, difficulty).flatMap(([level, n]) =>
    Array.from({ length: Math.ceil(n / BRIEF_MAX) }, (_, i): [string, number] => [level, Math.min(BRIEF_MAX, n - i * BRIEF_MAX)]));
}

/** Pure: how far an order is. Questions already written finish their checks even after it was cancelled. */
export function statusOf(o: Pick<OrderRow, 'briefs' | 'open' | 'cancelled' | 'made' | 'moving'>): CountryOrder['status'] {
  if (o.cancelled === o.briefs) return 'cancelled';
  if (o.open === 0 && o.moving === 0) return 'done';
  return o.made === 0 ? 'planned' : 'writing';
}

/** Pure: an order as the page shows it, with the person's own words. */
export const orderView = (o: OrderRow): CountryOrder => ({
  id: o.id, about: o.topic.replace(/^For players in [^:]+: /, ''), category: o.category ?? 'A category that is gone', game: o.game,
  wanted: o.wanted, made: o.made, live: o.live, places: placesOf(o), out: o.out, status: statusOf(o), by: o.by, at: new Date(o.at).toISOString(),
});

export type OrderGame = 'kick-off' | 'quiz';
/** Pure: whether an order from this country (null: for everybody) can go to a category. The orders and the page both ask here. */
export const takesOrder = (c: Pick<OrderCategory, 'fits' | 'only' | 'home'>, market: string | null): boolean => c.fits && (!c.only || (market !== null && c.home === market));

const SAID: Readonly<Record<OrderGame, string>> = { 'kick-off': 'Kick Off', quiz: 'the quiz' };

/**
 * Pure: the category an order goes to, or one sentence saying what can be chosen instead. Without a choice it is the
 * country's own category with the most questions; nothing is ever guessed from what the questions are about. `market`
 * null: for everybody, so one that only one country sees cannot be chosen.
 */
export function categoryFor(all: readonly OrderCategory[], market: { code: string; name: string } | null, game: OrderGame, chosen?: string): { id: string; name: string } | { sorry: string; choices: Array<{ id: string; name: string }> } {
  const open = all.filter((c) => takesOrder(c, market?.code ?? null));
  const choices = [...open].sort((a, b) => (market ? Number(b.home === market.code) - Number(a.home === market.code) : 0) || b.questions - a.questions || a.name.localeCompare(b.name)).map(({ id, name }) => ({ id, name }));
  const names = choices.slice(0, NAMED).map((c) => c.name).join(', ');
  const which = choices.length ? `You can choose: ${names}${choices.length > NAMED ? ` and ${choices.length - NAMED} more` : ''}.` : 'There is no category to choose yet.';
  if (chosen) {
    const mine = open.find((c) => c.id === chosen);
    if (mine) return { id: mine.id, name: mine.name };
    const known = all.find((c) => c.id === chosen);
    return { sorry: `${!known ? 'That category is not there any more' : known.fits ? `${known.name} is only for players of another country` : `${known.name} is not in ${SAID[game]}`}. ${which}`, choices };
  }
  if (!market) return { sorry: `Choose the category these questions go to. ${which}`, choices };
  const own = choices.find((c) => open.some((o) => o.id === c.id && o.home === market.code));
  return own ?? { sorry: `${market.name} has no category of its own in ${SAID[game]}. ${which}`, choices };
}

/** Whether questions written for a category reach Kick Off: it is in the game, or waits to be. `fresh`: throws rather than answer from an old catalog. */
async function kickOffFits(fresh = false): Promise<(c: { id: string; slug: string }) => boolean> {
  const [catalog, next] = await Promise.all([
    zoneCategoryCatalog.read(),
    sql<Array<{ slug: string }>>`SELECT jsonb_array_elements_text(value) AS slug FROM harness.policies WHERE key = 'classic.kick_off.next' AND jsonb_typeof(value) = 'array'`,
  ]);
  if (fresh && catalog.oldSince !== null) throw new Error('The Kick Off catalog could not be read again');
  const live = new Set([...catalog.value.categories, ...(catalog.value.own ?? [])].map((c) => c.id));
  const waiting = new Set(next.map((r) => r.slug));
  return (c) => live.has(c.id) || waiting.has(c.slug);
}

/** Every category in use, and whether questions written for it reach the game. */
async function categoriesFor(game: OrderGame): Promise<OrderCategory[]> {
  const rows = await sql<Array<Omit<OrderCategory, 'fits'> & { slug: string }>>`
    SELECT c.id, c.slug, trim(coalesce(c.name ->> 'en', c.slug)) AS name, c.market AS home, c.market_only AS only,
           (SELECT count(*)::int FROM public.questions q WHERE q.category_id = c.id AND q.status = 'published') AS questions
      FROM public.categories c WHERE c.is_active`;
  const fits = game === 'quiz' ? () => true : await kickOffFits();
  return rows.map((r) => ({ ...r, fits: fits(r) }));
}

async function person(userId: string | null | undefined, what: string): Promise<string> {
  const me = await hqService.actingMember(userId);
  if (me.kind !== 'human' || me.status !== 'active') throw new AuthorizationError(`Only active team members can ${what}.`);
  return me.name || 'a team member';
}

async function countryOf(code: string): Promise<{ code: string; name: string }> {
  const market = (await marketsService.list()).find((m) => m.code === code);
  // "Everywhere else" is no country: nobody could say who the questions are for.
  if (!market) throw code === 'other' ? new ValidationError('Questions can only be ordered for one country', { field: 'market' }) : new NotFoundError('Country not found');
  return market;
}

type Takes = Array<Pick<OrderCategory, 'id' | 'home' | 'only'> & { kickOff: boolean }>;
const takesCache = steadyCache<Takes>(300_000, 60_000);

export const countryOrders = {
  /**
   * The categories an order from this country can go to, by id, for both kinds of order. For the page, so up to five
   * minutes old: the order itself always asks afresh. Throws when it could not be read again: an old answer offers what may be refused.
   */
  async takes(market: string): Promise<Record<OrderGame, ReadonlySet<string>>> {
    const { value, old } = await takesCache.get(async () => {
      const [rows, fits] = await Promise.all([sql<Array<{ id: string; slug: string; home: string | null; only: boolean }>>`SELECT id, slug, market AS home, market_only AS only FROM public.categories WHERE is_active`, kickOffFits(true)]);
      return rows.map((r) => ({ id: r.id, home: r.home, only: r.only, kickOff: fits(r) }));
    });
    if (old) throw new Error('Where orders can go could not be read again');
    const idsOf = (game: OrderGame) => new Set(value.filter((c) => takesOrder({ ...c, fits: game === 'quiz' || c.kickOff }, market)).map((c) => c.id));
    return { 'kick-off': idsOf('kick-off'), quiz: idsOf('quiz') };
  },

  /** The categories an order can go to: every one people of some country see, by name. `only`: just that country sees it. */
  async categories(game: OrderGame): Promise<Array<Pick<OrderCategory, 'id' | 'name' | 'home' | 'only' | 'questions'>>> {
    return (await categoriesFor(game)).filter((c) => c.fits).map(({ id, name, home, only, questions }) => ({ id, name, home, only, questions })).sort((a, b) => a.name.localeCompare(b.name));
  },

  async list(market: string | null): Promise<Array<CountryOrder & { market: string | null }>> {
    return (await harnessRepo.orders(market)).map((o) => ({ ...orderView(o), market: o.market }));
  },

  /** One order, however many were made since. */
  async find(id: string): Promise<(CountryOrder & { market: string | null }) | null> {
    const [o] = await harnessRepo.orders(null, id);
    return o ? { ...orderView(o), market: o.market } : null;
  },

  /** For tests: the next read asks again. */
  clearCache(): void { takesCache.clear(); },

  /** `code` null: for everybody. */
  async create(code: string | null, body: CreateCountryOrderBody, userId: string | null | undefined): Promise<CountryOrder> {
    const by = await person(userId, 'order questions');
    const market = code === null ? null : await countryOf(code);
    const category = categoryFor(await categoriesFor(body.game), market, body.game, body.categoryId);
    if ('sorry' in category) throw new ValidationError(category.sorry, { field: 'categoryId', categories: category.choices });
    const id = await harnessRepo.createOrder({ categoryId: category.id, parts: partsOf(body.count, body.difficulty), topic: market ? forPlayersIn(market.name, body.about) : body.about, market: market?.code ?? null, forGame: body.game, by });
    await harnessRepo.note('steering', `${by} ordered ${body.count} ${body.count === 1 ? 'question' : 'questions'} for ${market?.name ?? 'everybody'} (${category.name}, for ${SAID[body.game]}): ${body.about}`).catch(() => undefined);
    return orderView((await harnessRepo.orders(null, id))[0]!);
  },

  /**
   * For the solo games of one country: they go to its players alone, like an order of the local desk (`local_game`), and never
   * into a category everybody has. Money Drop is the one that asks such questions.
   */
  async createLocal(code: string, body: Omit<CreateCountryOrderBody, 'game' | 'categoryId'>, userId: string | null | undefined): Promise<CountryOrder> {
    const by = await person(userId, 'order questions');
    const market = await countryOf(code);
    const [category] = await sql<Array<{ id: string }>>`SELECT id FROM public.categories WHERE slug = ${`${LOCAL_CATEGORY}${code}`} AND market = ${code} AND market_only`;
    if (!category) throw new ValidationError(`Daily challenges have no questions of their own for ${market.name} yet. Ask for Kick Off, or for all countries.`, { field: 'market' });
    const id = await harnessRepo.createOrder({ categoryId: category.id, parts: partsOf(body.count, body.difficulty, deskLevels), topic: forPlayersIn(market.name, body.about), market: code, forGame: 'daily-challenges', localGame: 'moneyDrop', by });
    await harnessRepo.note('steering', `${by} ordered ${body.count} ${body.count === 1 ? 'question' : 'questions'} for players in ${market.name} alone (Money Drop): ${body.about}`).catch(() => undefined);
    return orderView((await harnessRepo.orders(null, id))[0]!);
  },

  /** `code` null: whoever it was ordered for. */
  async cancel(code: string | null, id: string, userId: string | null | undefined): Promise<CountryOrder> {
    const by = await person(userId, 'cancel orders');
    const market = code === null ? null : await countryOf(code);
    const [order] = await harnessRepo.orders(market?.code ?? null, id);
    if (!order) throw new NotFoundError('Order not found');
    if (!(await harnessRepo.cancelOrder(id, by))) throw new ConflictError('This order is already finished or cancelled.');
    await harnessRepo.note('steering', `${by} cancelled an order${market ? ` for ${market.name}` : ''}: ${orderView(order).about}`).catch(() => undefined);
    return orderView((await harnessRepo.orders(null, id))[0]!);
  },
};
