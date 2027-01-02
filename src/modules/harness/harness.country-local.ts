import { boardId } from '../football-grid/football-grid-board-id.js';
import { logger } from '../../core/logger.js';
import { type sql, withStatementTimeout } from '../../db/index.js';
import { addDays } from '../analytics-board/analytics-board.days.js';
import { releaseDay } from '../buscaminas/buscaminas.days.js';
import { steadyCache } from '../hq/hq.cache.js';
import { ZONE_PICKABLE_MIN, ZONE_PICKABLE_STATS_MIN, zoneCategoryCatalog, type ZoneCategoryCatalog } from '../room/games/zone-match/zone-match.categories.js';
import { ROOM_LOCALES } from '../room/room.types.js';
import { countryOrders, type OrderGame } from './harness.country-orders.js';
import { LOCAL_CATEGORY } from './harness.local-desk.pure.js';
import { countryOf, countryOfName } from './harness.days.places.js';
import { fromTopic, isAboutPlace } from './harness.days.top10.js';
import { partyQuizCategories, STEERED, type SteeredCategory } from './harness.market-mix.js';
import { ticTacToeBoards } from './harness.ranked-runway.js';
import { PLACES, type Place } from './harness.wishes.days.js';

// HQ → Content → Countries, "About Turkey, by game": what exists in each game that is about one country. Read for all
// countries at once and kept a few minutes, so looking at the next country reads nothing.

/** The days the page looks ahead, today included. */
export const LOCAL_DAYS = 30;
const READ_MS = 8_000;
/** The quiz games: each draws from the question bank by rules of its own. */
const QUIZ_READS = {
  'free-kicks': () => STEERED['free-kicks']!.categories(), 'party-quiz': partyQuizCategories, 'daily-challenges': () => STEERED['daily-challenges']!.categories(),
};
export type QuizLine = keyof typeof QUIZ_READS;
const QUIZ_LINES = Object.keys(QUIZ_READS) as QuizLine[];

/** A category about the country. `open`: Kick Off offers it. `filling`: Kick Off has some of its questions, not enough. `bank`: in use, but not in Kick Off. `off`: switched off. */
export interface LocalCategory {
  id: string; name: string; state: 'open' | 'filling' | 'bank' | 'off';
  /** In Kick Off, and those of its kind (one right answer of four) in the question bank. */
  questions: number; bank: number;
  /**
   * What it lacks before Kick Off can open it: questions, number questions, a picture, its name in every language.
   * `checked` false: Kick Off has none of its questions yet and takes only those that pass its checks, so `questions` is
   * the least it needs.
   */
  needs: { checked: boolean; questions: number; numbers: number; picture: boolean; names: boolean };
  /** Whether an order from this country can go to it. Null: could not be read. */
  takes: Record<OrderGame, boolean> | null;
}
export interface CountryLocal {
  /** When it was read. `old`: it could not be read again since. */
  at: string; old: boolean;
  days: number;
  /** How many countries, and national teams, it stands for. */
  countries: number; teams: number;
  /** Null: could not be read. */
  categories: LocalCategory[] | null;
  /** Its categories each quiz game can deal from, with how many questions that game can deal. Null: could not be read. */
  quiz: Record<QuizLine, Array<{ id: string; name: string; questions: number }> | null>;
  /** Its own Tic Tac Toe boards that a match can be dealt now. */
  boards: number;
  /** Auction packs kept for people of this country. */
  packs: Array<{ name: string; footballers: number; /** Also for people who play in its language. */ languages: boolean }>;
  /** How many of the next `days` days of each daily game have something about it. */
  ahead: Record<'grid-daily' | 'tenable' | 'football-race' | 'shared-player', number>;
}

interface CategoryRow { id: string; market: string; name: string; active: boolean; bank: number; picture: boolean; names: boolean }
export interface LocalRows {
  categories: CategoryRow[];
  boards: Array<{ theme: string; n: number }>;
  packs: Array<{ name: string; countries: string[]; languages: boolean; footballers: number }>;
  grid: Array<{ day: string; theme: string }>;
  top: Array<{ day: string; topic: string; about: string[] | null }>;
  race: Array<{ day: string; racers: string[] }>;
  pairs: Array<{ day: string; clubs: string[] }>;
}
type Kick = Pick<ZoneCategoryCatalog, 'categories' | 'filling' | 'own' | 'ownFilling'>;
type Takes = Readonly<Record<OrderGame, ReadonlySet<string>>>;
/** What is read on its own; null: it could not be. */
export interface LocalParts { kickOff: Kick | null; takes: Takes | null; quiz: Record<QuizLine, readonly SteeredCategory[] | null> }

/** Pure: a category as an editor reads it. */
export function localCategory(row: CategoryRow, kickOff: Kick, takes: Takes | null): LocalCategory {
  const open = kickOff.categories.find((c) => c.id === row.id) ?? kickOff.own?.find((c) => c.id === row.id);
  const some = [...(kickOff.filling ?? []), ...(kickOff.ownFilling ?? [])].find((c) => c.id === row.id);
  const inside = some !== undefined && some.questions > 0;
  return {
    id: row.id, name: row.name, bank: row.bank, questions: open?.questions ?? some?.questions ?? 0,
    state: open ? 'open' : inside ? 'filling' : row.active ? 'bank' : 'off',
    takes: takes && { 'kick-off': takes['kick-off'].has(row.id), quiz: takes.quiz.has(row.id) },
    needs: open ? { checked: true, questions: 0, numbers: 0, picture: false, names: false } : {
      checked: inside, questions: Math.max(0, ZONE_PICKABLE_MIN - (inside ? some.questions : row.bank)), numbers: Math.max(0, ZONE_PICKABLE_STATS_MIN - (some?.numbers ?? 0)),
      // One with questions in there already has both.
      picture: !inside && !row.picture, names: !inside && !row.names,
    },
  };
}

const ORDER: Record<LocalCategory['state'], number> = { open: 0, filling: 1, bank: 2, off: 3 };
const NOWHERE: Place = { clubs: [], lists: [], nations: [] };
const clubCountry = (key: string): string | null => countryOf(key) ?? countryOfName(key.replaceAll('-', ' '));

/** Pure: what there is about one country. `countries`: its country codes, as the auction packs name them. `today`: the days are counted from it on. */
export function localOf(market: { code: string; countries: readonly string[] }, rows: LocalRows, { kickOff, takes, quiz }: LocalParts, today = '', place: Place = PLACES[market.code] ?? NOWHERE): Omit<CountryLocal, 'at' | 'old'> {
  const last = today && addDays(today, LOCAL_DAYS - 1);
  const daysOf = <T extends { day: string }>(list: readonly T[], has: (r: T) => boolean) => new Set(list.filter((r) => r.day >= today && (!last || r.day <= last) && has(r)).map((r) => r.day)).size;
  return {
    days: LOCAL_DAYS, countries: market.countries.length, teams: place.nations.length,
    quiz: Object.fromEntries(QUIZ_LINES.map((g) => [g, quiz[g]?.filter((c) => c.home === market.code).map(({ id, name, questions }) => ({ id, name, questions })).sort((a, b) => b.questions - a.questions || a.name.localeCompare(b.name)) ?? null])) as CountryLocal['quiz'],
    categories: kickOff && rows.categories.filter((c) => c.market === market.code).map((c) => localCategory(c, kickOff, takes))
      .sort((a, b) => ORDER[a.state] - ORDER[b.state] || b.questions - a.questions || b.bank - a.bank || a.name.localeCompare(b.name)),
    boards: rows.boards.find((b) => b.theme === place.boards)?.n ?? 0,
    packs: rows.packs.filter((p) => p.countries.some((c) => market.countries.includes(c))).map(({ name, footballers, languages }) => ({ name, footballers, languages })),
    ahead: {
      'grid-daily': daysOf(rows.grid, (r) => r.theme === place.boards),
      tenable: daysOf(rows.top, (r) => isAboutPlace({ about: r.about ?? fromTopic(r.topic).about }, place)),
      'football-race': daysOf(rows.race, (r) => r.racers.some((n) => place.nations.includes(n))),
      'shared-player': daysOf(rows.pairs, (r) => r.clubs.some((c) => place.clubs.includes(clubCountry(c) ?? '-'))),
    },
  };
}

const rowsCache = steadyCache<LocalRows>(300_000, 60_000);
/** One connection, one small read after another: the boards and days are a few thousand short rows, no answer is read. */
const readRows = (today: string) => rowsCache.get(() => withStatementTimeout(async (t) => {
  const tx = t as unknown as typeof sql;
  // One day more than the page looks ahead: after midnight the same rows still hold its last day.
  const last = addDays(today, LOCAL_DAYS);
  return {
    categories: [...await tx<CategoryRow[]>`
      SELECT c.id::text AS id, c.market, trim(coalesce(c.name ->> 'en', c.slug)) AS name, c.is_active AS active, c.image_url IS NOT NULL AS picture, c.name ?& ${[...ROOM_LOCALES]}::text[] AS names,
             (SELECT count(*)::int FROM public.questions q WHERE q.category_id = c.id AND q.status = 'published' AND q.type = 'mcq_single') AS bank
        FROM public.categories c WHERE c.market IS NOT NULL AND c.slug NOT LIKE ${`${LOCAL_CATEGORY}%`}`],
    boards: (await ticTacToeBoards(Object.values(PLACES).flatMap((p) => p.boards ?? []), tx)).map((b) => ({ theme: b.theme, n: b.different })),
    packs: [...await tx<LocalRows['packs']>`
      SELECT coalesce(p.title ->> 'en', p.slug) AS name, p.audience_countries AS countries, p.audience_languages <> '{}' AS languages, (SELECT count(*)::int FROM public.auction_pack_cards c WHERE c.pack_id = p.id) AS footballers
        FROM public.auction_packs p WHERE p.status = 'active' AND p.in_ranked_rotation AND p.audience_countries <> '{}' ORDER BY p.sort_order, 1`],
    grid: [...await tx<LocalRows['grid']>`
      SELECT g.day::text AS day, b.theme FROM public.grid_daily_days g JOIN public.football_grid_boards b ON b.id = ${boardId(tx, tx`g.board ->> 'boardId'`)} WHERE g.day BETWEEN ${today}::date AND ${last}::date
         -- Reserved: a board is held for the day, but no player gets it yet.
         AND NOT g.board ? 'reserved'`],
    top: [...await tx<LocalRows['top']>`
      SELECT d.day::text AS day, coalesce(d.list ->> 'topicKey', '') AS topic, t.about FROM public.tenable_days d LEFT JOIN harness.top_lists t ON t.topic_key = d.list ->> 'topicKey' WHERE d.day BETWEEN ${today}::date AND ${last}::date`],
    race: [...await tx<LocalRows['race']>`
      SELECT day::text AS day, race -> 'racers' AS racers FROM public.football_race_days WHERE day BETWEEN ${today}::date AND ${last}::date`],
    pairs: [...await tx<LocalRows['pairs']>`
      SELECT d.day::text AS day, ARRAY(SELECT c FROM jsonb_array_elements(d.pairs -> 'pairs') AS p, LATERAL (VALUES (p -> 'a' ->> 'key'), (p -> 'b' ->> 'key')) AS v(c) WHERE c IS NOT NULL) AS clubs
        FROM public.shared_player_days d WHERE d.day BETWEEN ${today}::date AND ${last}::date`],
  };
}, READ_MS));

/** A part of the page that stands without it. */
const orNull = <T>(what: string, read: Promise<T>): Promise<T | null> => read.catch((err: unknown) => { logger.warn({ err, what }, 'About a country: a part could not be read'); return null; });

const quizCache = Object.fromEntries(QUIZ_LINES.map((g) => [g, steadyCache<SteeredCategory[]>(300_000, 60_000)])) as Record<QuizLine, ReturnType<typeof steadyCache<SteeredCategory[]>>>;

export const countryLocal = {
  async of(market: { code: string; countries: readonly string[] }): Promise<CountryLocal> {
    const today = releaseDay();
    const [{ at, old, value }, catalog, takes, ...lines] = await Promise.all([
      readRows(today), orNull('Kick Off', zoneCategoryCatalog.read()), orNull('orders', countryOrders.takes(market.code)),
      ...QUIZ_LINES.map((g) => orNull(g, quizCache[g].get(QUIZ_READS[g]))),
    ]);
    const quiz = Object.fromEntries(QUIZ_LINES.map((g, i) => [g, lines[i]?.value ?? null])) as LocalParts['quiz'];
    // As old as its oldest part that could not be read again.
    const kickOffOld = catalog?.oldSince ?? null;
    const stale = [...(old ? [at] : []), ...(kickOffOld === null ? [] : [kickOffOld]), ...lines.flatMap((l) => (l?.old ? [l.at] : []))];
    return { at: new Date(stale.length ? Math.min(...stale) : at).toISOString(), old: stale.length > 0, ...localOf(market, value, { kickOff: catalog?.value ?? null, takes, quiz }, today) };
  },
  clearCache(): void { rowsCache.clear(); for (const c of Object.values(quizCache)) c.clear(); },
};
