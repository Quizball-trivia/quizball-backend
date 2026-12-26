import { NotFoundError, ValidationError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { addDays, georgiaToday } from '../analytics-board/analytics-board.days.js';
import { ttlCache } from '../hq/hq.cache.js';
import { MIX_WEIGHTS, OTHER_MARKET, marketMixRepo, marketsService, weightsFor, type MixLevel, type StoredMixRow } from '../markets/index.js';
import { ZONE_DRAFT_POOL } from '../room/games/zone-match/zone-match.engine.js';
import { QUIZ, QUIZ_GAMES } from './harness.country-count.js';
import { countryLocal, type CountryLocal } from './harness.country-local.js';
import { countryOrders, type CountryOrder } from './harness.country-orders.js';
import { GAMES, type GameGroup } from './harness.games.js';
import { EVERYWHERE_ELSE, STEERED, chancesFor, setLevels, type SteeredCategory } from './harness.market-mix.js';
import { harnessRepo } from './harness.repo.js';
import type { SetCountryLevelsBody } from './harness.schemas.js';

// HQ → Content → Countries: what the people of a country play, category by category, and what a person can change there.
// The plays are counted once a day (harness.country-count.ts); here they are only added up.

export interface CountryList {
  at: string; from: string | null; to: string | null; counted: number; days: number;
  countries: Array<{ code: string; name: string; countries: string[]; people: number; share: number; changed: number; orders: number }>;
}
export interface CountryView {
  at: string; code: string; name: string; days: number; counted: number; people: number; share: number;
  games: Array<{ key: string; name: string; people: number; plays: number; share: number; everyone: number; steer: 'category' | 'pack' | null; why: string; changed: number }>;
  orders: CountryOrder[];
  /** `inKickOff` null: could not be read. */
  own: Array<{ id: string; name: string; questions: number; inKickOff: boolean | null }>;
  /** What there is about it in each game. Null: everywhere else, or it could not be read now. */
  local: CountryLocal | null;
}
interface Told { offered: number; picked: number; banned: number; answered: number; correct: number; plays: number }
export interface CountryGame {
  at: string; code: string; key: string; name: string; days: number; counted: number; steer: 'category' | 'pack' | null; offered: number | null;
  rows: Array<Told & {
    key: string; name: string; home: string | null; questions: number; level: MixLevel; by: string | null; setAt: string | null; chance: number | null;
    /** The most different people on any one day. */
    people: number; everyone: Told; worldCup?: 'card' | 'part' | null;
    /** Whether an order for questions from this country can go to it. Null: could not be read, or the game takes no orders. */
    orderable: boolean | null;
  }>;
}

interface Game { key: string; name: string; group: GameGroup; closed: boolean }
const QUIZ_NAME = 'Old Kickoff, Friendly and Party Quiz';
/** The games of the page. The three old quiz games are one line: they play the same categories and share their levels. */
const games = (): Game[] => GAMES.filter((g) => g.group !== 'partner').flatMap((g) => (!QUIZ_GAMES.includes(g.key)
  ? [{ key: g.key, name: g.name, group: g.group, closed: g.state() === 'retired' }]
  : g.key === QUIZ_GAMES[0] ? [{ key: QUIZ, name: QUIZ_NAME, group: g.group, closed: false }] : []));

/** Pure: a game's key on this page, from any of its names. */
export function gameKey(name: string): string {
  const key = name.replaceAll('_', '-');
  return QUIZ_GAMES.includes(key) ? QUIZ : key === 'kick-off' ? 'zone-match' : key;
}

const WHY: Readonly<Record<string, string>> = { auction: 'A pack kept for a country is one of those that can come up when everybody at the table is from there or plays in its language', 'football-grid': 'Players choose the pack themselves' };
/** Pure: why a country cannot be shown more or less of something in a game yet; '' where it can. */
export function whyNot(game: Pick<Game, 'key' | 'group' | 'closed'>): string {
  if (STEERED[game.key]) return '';
  if (game.closed) return 'This game is closed';
  return WHY[game.key]
    ?? (game.group === 'daily' ? 'Everyone gets the same puzzle that day' : game.group === 'live' ? 'Everyone in the show gets the same questions' : 'Its content does not say which country it is about yet');
}

const part = (n: number, of: number) => (of > 0 ? n / of : 0);

interface Whole { from: string; to: string; counted: number; people: Array<{ market: string; game: string; people: number }>; plays: Array<{ market: string; game: string; plays: number }> }
/** Pure: the games of one country, the most played first. A game nobody plays anywhere is left out unless it can be steered. */
export function gamesOf(whole: Pick<Whole, 'people' | 'plays'>, market: string, list: readonly Game[], changed: (key: string) => number): CountryView['games'] {
  const sum = (key: string | null, here: boolean) => whole.plays.reduce((n, r) => n + ((key === null || gameKey(r.game) === key) && (!here || r.market === market) ? r.plays : 0), 0);
  const [mine, all] = [sum(null, true), sum(null, false)];
  return list.flatMap((g) => {
    const why = whyNot(g);
    const [plays, everyone] = [sum(g.key, true), sum(g.key, false)];
    if (everyone === 0 && why) return [];
    return [{
      key: g.key, name: g.name, people: whole.people.find((r) => r.market === market && r.game === g.key)?.people ?? 0, plays, share: part(plays, mine), everyone: part(everyone, all),
      steer: why ? null : ('category' as const), why, changed: changed(g.key),
    }];
  }).sort((a, b) => b.plays - a.plays || b.everyone - a.everyone);
}

export interface PlayRow extends Told { market: string; key: string; people: number }
const NONE: Told = { offered: 0, picked: 0, banned: 0, answered: 0, correct: 0, plays: 0 };
const told = (r: Told): Told => ({ offered: r.offered, picked: r.picked, banned: r.banned, answered: r.answered, correct: r.correct, plays: r.plays });
const add = (a: Told, b: Told): Told => ({ offered: a.offered + b.offered, picked: a.picked + b.picked, banned: a.banned + b.banned, answered: a.answered + b.answered, correct: a.correct + b.correct, plays: a.plays + b.plays });

/** Pure: the categories of a game for one country: what was played, what is set, and how likely each is. */
export function rowsOf(market: string, categories: readonly SteeredCategory[], plays: readonly PlayRow[], levels: readonly StoredMixRow[], chance: Record<string, number> | null, takes: ReadonlySet<string> | null = null): CountryGame['rows'] {
  const set = new Map(levels.filter((l) => l.scope === 'category' && l.market === market && l.level in MIX_WEIGHTS).map((l) => [l.key, l]));
  const here = new Map(plays.filter((p) => p.market === market).map((p) => [p.key, p]));
  const everyone = new Map<string, Told>();
  for (const p of plays) everyone.set(p.key, add(everyone.get(p.key) ?? NONE, p));
  return categories
    // What is only for players of another country never reaches this one.
    .filter((c) => !c.only || c.home === market)
    .map((c) => {
      const [level, mine] = [set.get(c.id), here.get(c.id)];
      return {
        key: c.id, name: c.name, home: c.home, questions: c.questions, level: (level?.level as MixLevel | undefined) ?? 'normal', by: level?.set_by ?? null, setAt: level ? new Date(level.updated_at).toISOString() : null,
        chance: chance ? (chance[c.id] ?? 0) : null, ...told(mine ?? NONE), people: mine?.people ?? 0, everyone: everyone.get(c.id) ?? { ...NONE }, worldCup: c.worldCup, orderable: takes && takes.has(c.id),
      };
    })
    .sort((a, b) => b.plays - a.plays || b.everyone.plays - a.everyone.plays || a.name.localeCompare(b.name));
}

const wholeCache = ttlCache<number, Whole>(300_000);
async function wholeOf(days: number): Promise<Whole> {
  return wholeCache.get(days, async () => {
    const to = addDays(georgiaToday(), -1);
    const from = addDays(to, 1 - days);
    const [counted, people, plays] = await Promise.all([
      sql<[{ n: number }]>`SELECT count(*)::int AS n FROM harness.country_plays_days WHERE counted_at IS NOT NULL AND day BETWEEN ${from}::date AND ${to}::date`,
      sql<Whole['people']>`SELECT market, game, count(*)::int AS people FROM harness.country_people WHERE last_day >= ${from}::date GROUP BY 1, 2`,
      sql<Whole['plays']>`SELECT market, game, sum(plays)::int AS plays FROM harness.country_plays WHERE day BETWEEN ${from}::date AND ${to}::date AND key = '' GROUP BY 1, 2`,
    ]);
    return { from, to, counted: counted[0].n, people, plays };
  });
}

const playsCache = ttlCache<string, PlayRow[]>(300_000);
/** One game inside, for every country at once: looking at the next country reads nothing. */
async function playsOf(key: string, days: number): Promise<PlayRow[]> {
  const { from, to } = await wholeOf(days);
  return playsCache.get(`${key}:${from}:${to}`, async () => [...await sql<PlayRow[]>`
    SELECT market, key, max(people)::int AS people, sum(plays)::int AS plays, sum(offered)::int AS offered, sum(picked)::int AS picked, sum(banned)::int AS banned, sum(answered)::int AS answered, sum(correct)::int AS correct
      FROM harness.country_plays WHERE game = ${key} AND key <> '' AND day BETWEEN ${from}::date AND ${to}::date GROUP BY 1, 2`]);
}

/** Levels that say something, of every steered game. */
async function levelCounts(): Promise<Array<{ market: string; mix: string; n: number }>> {
  return sql`SELECT market, game AS mix, count(*)::int AS n FROM public.market_mix WHERE scope = 'category' AND game = ANY(${Object.values(STEERED).map((s) => s.mix)}::text[]) GROUP BY 1, 2`;
}

/** The names of packs players choose from. */
async function packsOf(key: string, plays: readonly PlayRow[]): Promise<SteeredCategory[]> {
  const titles = key === 'auction' ? new Map((await sql<Array<{ slug: string; title: string | null }>>`SELECT slug, title ->> 'en' AS title FROM public.auction_packs`).map((p) => [p.slug, p.title])) : new Map<string, string | null>();
  const words = (slug: string) => slug.replaceAll('-', ' ').replace(/^./, (c) => c.toUpperCase());
  return [...new Set(plays.map((p) => p.key))].map((slug) => ({ id: slug, name: titles.get(slug) || words(slug), home: null, only: false, questions: 0, worldCup: null }));
}

async function markets() {
  return [...(await marketsService.list()), { code: OTHER_MARKET, name: EVERYWHERE_ELSE, countries: [] as string[] }];
}
async function marketOf(code: string) {
  const market = (await markets()).find((m) => m.code === code);
  if (!market) throw new NotFoundError('Country not found');
  return market;
}
function gameOf(name: string): Game {
  const game = games().find((g) => g.key === gameKey(name));
  if (!game) throw new NotFoundError('Game not found');
  return game;
}

export const countries = {
  async list(days: number): Promise<CountryList> {
    const [all, whole, levels, orders] = await Promise.all([markets(), wholeOf(days), levelCounts(), countryOrders.list(null)]);
    const people = new Map(whole.people.filter((r) => r.game === '').map((r) => [r.market, r.people]));
    const total = [...people.values()].reduce((n, x) => n + x, 0);
    const open = orders.filter((o) => o.status === 'planned' || o.status === 'writing');
    const rows = all.map((m) => ({
      code: m.code, name: m.name, countries: m.countries, people: people.get(m.code) ?? 0, share: part(people.get(m.code) ?? 0, total),
      changed: levels.reduce((n, l) => n + (l.market === m.code ? l.n : 0), 0), orders: open.filter((o) => o.market === m.code).length,
    }));
    return {
      at: new Date().toISOString(), from: whole.counted ? whole.from : null, to: whole.counted ? whole.to : null, counted: whole.counted, days,
      // Everywhere else is no country: it stays at the end.
      countries: rows.sort((a, b) => Number(a.code === OTHER_MARKET) - Number(b.code === OTHER_MARKET) || b.people - a.people || a.name.localeCompare(b.name)),
    };
  },

  async view(code: string, days: number): Promise<CountryView> {
    const market = await marketOf(code);
    const [whole, levels, orders, own, kickOff, local] = await Promise.all([
      wholeOf(days), levelCounts(), code === OTHER_MARKET ? [] : countryOrders.list(code), harnessRepo.homeCategories(code),
      STEERED['zone-match']!.categories().catch((err: unknown) => { logger.warn({ err, code }, 'The categories of Kick Off could not be read'); return null; }),
      // The rest of the page stands without it.
      code === OTHER_MARKET ? null : countryLocal.of(market).catch((err: unknown) => { logger.warn({ err, code }, 'What is about a country could not be read'); return null; }),
    ]);
    const live = kickOff && new Set(kickOff.map((c) => c.id));
    const people = whole.people.filter((r) => r.game === '');
    const mine = people.find((r) => r.market === code)?.people ?? 0;
    return {
      at: new Date().toISOString(), code, name: market.name, days, counted: whole.counted, people: mine, share: part(mine, people.reduce((n, r) => n + r.people, 0)),
      games: gamesOf(whole, code, games(), (key) => levels.find((l) => l.market === code && l.mix === STEERED[key]?.mix)?.n ?? 0),
      orders: orders.map(({ market: _market, ...order }) => order),
      own: own.map((c) => ({ ...c, inKickOff: live && live.has(c.id) })),
      local,
    };
  },

  async game(code: string, name: string, days: number): Promise<CountryGame> {
    const game = gameOf(name);
    await marketOf(code);
    const steered = STEERED[game.key];
    const [whole, plays, levels] = await Promise.all([wholeOf(days), playsOf(game.key, days), steered ? marketMixRepo.list(steered.mix) : []]);
    const categories = steered ? await steered.categories() : await packsOf(game.key, plays);
    const kickOff = game.key === 'zone-match';
    // Every game with categories to steer is one that orders are written for: Kick Off its own, the others share the bank.
    const takes = steered && code !== OTHER_MARKET
      ? await countryOrders.takes(code).then((t) => t[kickOff ? 'kick-off' : 'quiz'], (err: unknown) => { logger.warn({ err, code }, 'Where orders can go could not be read'); return null; }) : null;
    return {
      at: new Date().toISOString(), code, key: game.key, name: game.name, days, counted: whole.counted, steer: steered ? 'category' : null, offered: kickOff ? ZONE_DRAFT_POOL : null,
      rows: rowsOf(code, categories, plays, levels, kickOff ? chancesFor(categories, weightsFor(levels, 'category', [code])) : null, takes),
    };
  },

  async setLevels(code: string, name: string, body: SetCountryLevelsBody, days: number, userId: string | null | undefined): Promise<CountryGame> {
    const game = gameOf(name);
    await marketOf(code);
    const why = whyNot(game);
    if (why) throw new ValidationError(why, { field: 'game' });
    await setLevels({ market: code, game: game.key, keys: body.keys, level: body.level }, userId);
    return this.game(code, name, days);
  },

  /** For tests: the next read counts again. */
  clearCache(): void { wholeCache.clear(); playsCache.clear(); countryLocal.clearCache(); countryOrders.clearCache(); },
};
