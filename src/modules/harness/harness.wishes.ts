import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../../core/errors.js';
import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { hqService } from '../hq/index.js';
import { marketsService } from '../markets/index.js';
import { ttlCache } from '../hq/hq.cache.js';
import { countryOrders, type CountryOrder, type OrderGame } from './harness.country-orders.js';
import { DAY_GAMES, DAYS_AHEAD, dayBuilder, WISH_PLANS, WRITER } from './harness.days.js';
import { DRAWN_GAMES, drawnDays, isDrawnGame, type DrawnGame } from './harness.days.drawn.js';
import { GAMES } from './harness.games.js';
import { countriesOn, GRID_DAILY, releaseGridWish, roomOf } from './harness.days.grid.js';
import { GRID_DAILY_GAME } from '../grid-daily/grid-daily.repo.js';
import { isAboutPlace, standingOf, usedLists } from './harness.days.top10.js';
import type { CreateWishBody } from './harness.schemas.js';
import type { Places } from './harness.places.js';
import { PLACES, type Place } from './harness.wishes.days.js';

// HQ → Content → Games → Ask for content. A person says what they want, for which game and which country, and the maker
// that game already has takes it from there:
//
//   questions   Kick Off and the quiz games: the agents write them (harness.country-orders.ts)
//   people      Who Am I?: the Day Builder looks for footballers who fit the words
//   days        games whose days HQ makes by itself: some of the next days lean towards one country
//
// A game that is in no list here has one content for everybody, and `ONE_FOR_ALL` says why.

type Db = typeof sql;
/** Postgres: a lock was not free in time. */
const LOCK_TIMEOUT = '55P03';
export type { OrderGame };
export type WishKind = 'questions' | 'people' | 'days';

const QUESTIONS: Readonly<Record<string, OrderGame>> = { 'zone-match': 'kick-off', friendly: 'quiz', 'party-quiz': 'quiz', 'free-kicks': 'quiz', 'daily-challenges': 'quiz' };
/** What a day about a country is, and what of a country the game needs to have. */
const DAYS: Readonly<Record<string, { game: DrawnGame; has: (p: Place) => boolean; says: string }>> = {
  'shared-player': { game: 'shared-player', has: (p) => p.clubs.length > 0, says: 'Most of the ten pairs have a club of that country' },
  tenable: { game: 'tenable', has: (p) => p.lists.length > 0, says: 'The list of ten is about its league, its clubs or its footballers' },
  'grid-daily': { game: 'grid-daily', has: (p) => Boolean(p.boards), says: 'The board is one of that country’s own boards' },
  'football-race': { game: 'football-race', has: (p) => p.nations.length > 0, says: 'Its national team is one of the four that race' },
};
/** Nothing to choose by country, in the words the page shows. */
const ONE_FOR_ALL: Readonly<Record<string, string>> = {
  'name-chain': 'Every footballer counts here, so there is nothing to choose by country.',
  draft: 'The five big leagues take turns, and its days are ready for months.',
  codenames: 'It already has its own word board for each language.',
  'squad-spin': 'Its prizes are balanced over everybody who plays.',
  'football-grid': 'Players choose a country’s boards themselves when they play alone or with friends.',
  orshabatoba: 'Everybody plays the same show at the same time.',
  'weekend-league': 'Everybody plays the same questions.',
  'partner-games': 'The partner shows its own set.',
  auction: 'Its packs are chosen by language and country on the Auction page.',
};
const NOT_YET = 'Its maker cannot choose by country yet. Everybody gets the same.';

export interface WishOffer {
  kind: WishKind | null;
  /** Which agents' line writes the questions. */
  order: OrderGame | null;
  /** What is asked for. */
  unit: [string, string];
  /** What can be chosen. */
  amounts: readonly number[];
  /** Whether it takes words, or only a country. */
  words: boolean;
  /** The countries that can be chosen, with how many of the unit are left for each (null: as many as wanted). Null: any country. */
  markets: ReadonlyArray<{ market: string; left: number | null }> | null;
  /** What it means in this game, or why nothing can be asked. */
  says: string;
  /** What is asked for one country goes to its players alone, into a place of its own: there is no category to choose. */
  alone?: true;
}
const PEOPLE: WishOffer = { kind: 'people', order: null, unit: ['footballer', 'footballers'], amounts: [5, 10, 20], words: true, markets: null, says: 'Agents look for footballers who fit, write the clues and check them. They go into the next free days, among others.' };
const WRITTEN: Omit<WishOffer, 'order' | 'says'> = { kind: 'questions', unit: ['question', 'questions'], amounts: [10, 20, 40], words: true, markets: null };
/** Everybody plays the same day, so a country never takes all of them at once. */
const DAY_AMOUNTS = [1, 3, 5] as const;

const leftCache = ttlCache<'left', Map<string, Map<string, number>>>(60_000);
/** How many Top 10 lists and Tic Tac Toe boards are left for each country. */
async function left(): Promise<Map<string, Map<string, number>>> {
  const used = standingOf(await usedLists(sql));
  const lists = (await sql<Array<{ key: string; about: string[]; eids: string[] }>>`
    SELECT topic_key AS key, about, ARRAY(SELECT s->>'eid' FROM jsonb_array_elements(list->'slots') AS s) AS eids FROM harness.top_lists l
     WHERE off_at IS NULL AND NOT EXISTS (SELECT 1 FROM harness.content_marks m WHERE m.game = 'tenable' AND m.shelf = 'waiting' AND m.item_id = l.topic_key AND m.mark = 'bad')`)
    .filter((l) => used(l.key, l.eids) === 'free');
  const boards = new Map((await sql<Array<{ theme: string; n: number }>>`
    SELECT b.theme, count(DISTINCT b.canonical_checksum)::int AS n
      FROM football_grid_boards b JOIN football_grid_content_releases r ON r.id = b.release_id AND r.status = 'published' JOIN football_grid_board_difficulty d ON d.board_id = b.id
     WHERE b.theme = ANY(${Object.values(PLACES).flatMap((p) => p.boards ?? [])}) AND d.verdict <> 'retire' AND d.score >= ${GRID_DAILY.minScore}
       AND NOT EXISTS (SELECT 1 FROM grid_daily_boards g WHERE g.checksum = b.canonical_checksum OR g.board_id = b.id::text) GROUP BY 1`).map((r) => [r.theme, r.n]));
  // Where a country has days of its own, a wish takes from the same allowance as they do.
  const shared = (await countriesOn(sql, false)).map((c) => c.theme);
  const room = shared.length ? await roomOf(sql, shared) : new Map<string, number>();
  for (const theme of shared) boards.set(theme, Math.min(boards.get(theme) ?? 0, room.get(theme) ?? 0));
  const count = (n: (p: Place) => number) => new Map(Object.entries(PLACES).map(([market, p]) => [market, n(p)]));
  return new Map([
    ['tenable', count((p) => lists.filter((l) => isAboutPlace(l, p)).length)],
    ['grid-daily', count((p) => boards.get(p.boards ?? '') ?? 0)],
  ]);
}
/** Pure: how many more an open wish will still take from what is left. Those in the game and those held for it are taken already. */
export const stillTakes = (w: Pick<Asked, 'wanted' | 'ready' | 'held' | 'status'>): number => (w.status === 'done' ? 0 : Math.max(0, w.wanted - w.ready - w.held));
/** Without what open wishes have been promised already: another server may have taken those. */
async function leftNow(): Promise<Map<string, Map<string, number>>> {
  const [all, wishes] = await Promise.all([leftCache.get('left', left), wishRows().then(async (rows) => wishesAsked(rows.filter((r) => r.state === 'open' && r.game !== 'pistas')))]);
  const out = new Map([...all].map(([game, by]) => [game, new Map(by)]));
  for (const w of wishes) {
    const by = out.get(w.game);
    if (by && w.market) by.set(w.market, Math.max(0, (by.get(w.market) ?? 0) - stillTakes(w)));
  }
  return out;
}

/** Pure: what can be asked for in a game. `store`: HQ stores its days now. */
export function offerFor(game: string, leftOf: ReadonlyMap<string, ReadonlyMap<string, number>>, store: (game: string) => boolean): WishOffer {
  if (QUESTIONS[game]) return { ...WRITTEN, order: QUESTIONS[game]!, says: 'Agents write them, check every fact and put them into 12 languages. They reach the game the same day or the next.',
    ...(game === 'daily-challenges' && { alone: true as const, says: 'Agents write them, check every fact and put them into 12 languages. For all countries they reach the game the same day or the next. For one country only its players get them, in Money Drop, once somebody has said yes to them on the Local page.' }) };
  if (game === 'pistas' && store(game)) return PEOPLE;
  const days = DAYS[game];
  const none = (says: string): WishOffer => ({ kind: null, order: null, unit: ['day', 'days'], amounts: [], words: false, markets: [], says });
  if (!days) return none(ONE_FOR_ALL[game] ?? NOT_YET);
  if (!store(days.game)) return none('HQ does not store days for this game now.');
  const counted = leftOf.get(game);
  const markets = Object.entries(PLACES).filter(([, p]) => days.has(p)).map(([market]) => ({ market, left: counted ? counted.get(market) ?? 0 : null })).filter((m) => m.left !== 0);
  return { kind: 'days', order: null, unit: ['day', 'days'], amounts: DAY_AMOUNTS, words: false, markets, says: `${days.says}. Everybody plays the same day, so every country gets it.` };
}

/** One thing somebody asked for, and how far it is. */
export interface Asked {
  id: string; kind: WishKind; game: string; market: string | null; about: string; category: string | null; unit: [string, string];
  wanted: number; made: number; ready: number; out: number; days: string[];
  /** Days a board is held for that is not in the game yet. */
  held: number;
  /** How many of its days are like any other: too little about the country was left. */
  plain: number;
  /** Questions only: where the `ready` ones are. */
  places?: Places;
  status: CountryOrder['status']; by: string | null; at: string;
}
interface WishRow { id: string; game: string; market: string | null; about: string; amount: number; state: 'open' | 'cancelled'; by: string; at: Date }

const wishRows = (id: string | null = null, market: string | null = null): Promise<WishRow[]> => sql<WishRow[]>`
  SELECT id, game, market, about, amount, state, requested_by AS by, created_at AS at FROM harness.day_wishes
   WHERE (${id}::uuid IS NULL OR id = ${id}) AND (${market}::text IS NULL OR market = ${market}) AND created_at > now() - interval '90 days' ORDER BY created_at DESC LIMIT 200`;

/** Pure: how far a wish is, from what it has. `over`: nothing more is tried and nothing is on its way, so what is ready is all there will be. */
export function wishStatus(w: Pick<WishRow, 'amount' | 'state'>, made: number, ready: number, over = false): Asked['status'] {
  if (w.state === 'cancelled') return 'cancelled';
  if (ready >= w.amount || over) return 'done';
  return made > 0 ? 'writing' : 'planned';
}

/**
 * What the planner made of wishes for footballers. The jobs table is big and holds the wish only inside its input, so
 * its plans are found by the planner's finished jobs since the oldest wish (harness_jobs_agent_finished) and by the
 * plans still open (harness_jobs_one_live_round_plan).
 */
async function plansOf(rows: readonly WishRow[]): Promise<Array<{ wish: string; made: number; ready: number; out: number; days: string[]; plans: number; planning: boolean }>> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const since = new Date(Math.min(...rows.map((r) => new Date(r.at).getTime())));
  return sql`
    WITH plans AS (
      SELECT id, status, input->>'wish' AS wish FROM harness.jobs WHERE agent_slug = ${WRITER} AND finished_at >= ${since} AND kind = 'round_plan' AND input->>'wish' = ANY(${ids})
      UNION
      SELECT id, status, input->>'wish' FROM harness.jobs WHERE kind = 'round_plan' AND status IN ('queued', 'running') AND input->>'wish' = ANY(${ids})
    )
    SELECT j.wish, count(d.id)::int AS made, count(DISTINCT j.id)::int AS plans, bool_or(j.status IN ('queued', 'running')) AS planning, (count(*) FILTER (WHERE d.status IN ('ready', 'used')))::int AS ready, (count(*) FILTER (WHERE d.status = 'dropped'))::int AS out,
           coalesce(array_agg(DISTINCT d.used_on::text) FILTER (WHERE d.used_on IS NOT NULL), '{}') AS days
      FROM plans j LEFT JOIN harness.day_rounds d ON d.plan_job_id = j.id GROUP BY 1`;
}

async function wishesAsked(rows: readonly WishRow[]): Promise<Asked[]> {
  if (rows.length === 0) return [];
  const given = await sql<Array<{ wish: string; game: string; day: string; plain: boolean }>>`SELECT wish_id AS wish, game, day::text AS day, plain FROM harness.day_wish_days WHERE wish_id = ANY(${rows.map((r) => r.id)}::uuid[]) ORDER BY day`;
  const stored = new Set<string>(), held = new Set<string>();
  for (const game of new Set(given.map((g) => g.game))) {
    const def = DRAWN_GAMES[game as DrawnGame];
    if (!def) continue;
    // A board that is only held for a day is not in the game yet.
    const only = game === 'grid-daily' ? `jsonb_exists(board, 'reserved')` : 'false';
    for (const r of await sql.unsafe<Array<{ day: string; held: boolean }>>(`SELECT day::text AS day, ${only} AS held FROM public.${def.table} WHERE day = ANY($1::date[])`, [given.filter((g) => g.game === game).map((g) => g.day)])) (r.held ? held : stored).add(`${game}|${r.day}`);
  }
  const people = await plansOf(rows.filter((r) => r.game === 'pistas'));
  return rows.map((w) => {
    const p = people.find((x) => x.wish === w.id);
    const mine = given.filter((g) => g.wish === w.id);
    const days = p ? [...p.days].sort() : mine.filter((g) => stored.has(`${g.game}|${g.day}`)).map((g) => g.day);
    const made = p?.made ?? mine.length;
    const ready = p?.ready ?? days.length;
    const out = p?.out ?? 0;
    const over = p !== undefined && p.plans >= WISH_PLANS && !p.planning && ready + out >= made;
    return {
      id: w.id, kind: w.game === 'pistas' ? 'people' : 'days', game: w.game, market: w.market, about: w.about, category: null, unit: w.game === 'pistas' ? PEOPLE.unit : ['day', 'days'],
      wanted: w.amount, made, ready, out, days, held: mine.filter((g) => held.has(`${g.game}|${g.day}`)).length, plain: mine.filter((g) => g.plain).length, status: wishStatus(w, made, ready, over), by: w.by, at: new Date(w.at).toISOString(),
    };
  });
}
const orderAsked = (o: CountryOrder & { market: string | null }): Asked => ({
  id: o.id, kind: 'questions', game: o.game === 'kick-off' ? 'zone-match' : o.game, market: o.market, about: o.about, category: o.category, unit: ['question', 'questions'],
  wanted: o.wanted, made: o.made, ready: o.live, places: o.places, out: o.out, days: [], held: 0, plain: 0, status: o.status, by: o.by, at: o.at,
});

/** What the `days.*` settings say: whether HQ stores a game's days, and how many it keeps ready. */
async function daySettings(): Promise<{ store: (game: string) => boolean; keeps: (game: string) => number | null }> {
  const rows = new Map((await sql<Array<{ key: string; value: unknown }>>`SELECT key, value FROM harness.policies WHERE key LIKE 'days.%.store' OR key LIKE 'days.%.ahead'`).map((r) => [r.key, r.value]));
  const usual = (game: string) => (isDrawnGame(game) ? DRAWN_GAMES[game].ahead : Object.hasOwn(DAY_GAMES, game) ? DAYS_AHEAD : null);
  const store = (game: string) => rows.get(`days.${game}.store`) === true && usual(game) !== null;
  return { store, keeps: (game) => (store(game) ? (Number.isFinite(rows.get(`days.${game}.ahead`)) ? (rows.get(`days.${game}.ahead`) as number) : usual(game)) : null) };
}

async function member(userId: string | null | undefined): Promise<string> {
  const me = await hqService.actingMember(userId);
  if (me.kind !== 'human' || me.status !== 'active') throw new AuthorizationError('Only active team members can ask for content.');
  return me.name || 'a team member';
}
const note = (message: string) => sql`INSERT INTO harness.events (type, level, message) VALUES ('steering', 'info', ${message.slice(0, 1000)})`.then(() => undefined, () => undefined);

/** Starts the game's maker, so nobody waits for its next round. The answer does not wait for it: days take seconds to make. */
function startMaker(game: string, by: string): void {
  const run = game === 'pistas' ? dayBuilder.orderWishes() : drawnDays.build(DAYS[game]!.game, by);
  void run.catch((err: unknown) => logger.warn({ err, game }, 'A wish waits for the next round of its maker'));
}

/** Pure: why a wish for a country with days of its own is refused, in one sentence for none and for some. */
export const tooFewBoards = (left: number, country: string): string => `Not enough boards for ${country}: ${left === 0 ? 'none is' : left === 1 ? 'only 1 is' : `only ${left} are`} left beside its own days.`;

export const contentWishes = {
  /** Every game: what can be asked for in it and how many days HQ keeps ready by itself (null: it does not store its days). And everything that was asked for lately, the newest first. */
  async desk(): Promise<{ games: Record<string, { name: string; offer: WishOffer; keeps: number | null }>; markets: Array<{ code: string; name: string }>; asked: Asked[] }> {
    const [leftOf, days, markets, orders, wishes] = await Promise.all([leftNow(), daySettings(), marketsService.list(), countryOrders.list(null), wishRows().then(wishesAsked)]);
    return {
      markets: markets.map(({ code, name }) => ({ code, name })).sort((a, b) => a.name.localeCompare(b.name)),
      games: Object.fromEntries(GAMES.map(({ key, name }) => [key, { name, offer: offerFor(key, leftOf, days.store), keeps: key === 'sky-shot' ? config.SKY_SHOT_DAYS_AHEAD : days.keeps(key) }])),
      asked: [...orders.map(orderAsked), ...wishes].sort((a, b) => b.at.localeCompare(a.at)),
    };
  },

  /**
   * What was asked for one country, the newest first. Its own read: the desk stops at the newest 200 of all countries.
   * `peopleLately`: whether footballers were asked for in the last two weeks, however long the list is.
   */
  async askedFor(market: string): Promise<{ asked: Asked[]; peopleLately: boolean }> {
    const [orders, wishes, [lately]] = await Promise.all([
      countryOrders.list(market), wishRows(null, market).then(wishesAsked),
      sql<[{ people: boolean }]>`SELECT EXISTS (SELECT 1 FROM harness.day_wishes WHERE game = 'pistas' AND created_at > now() - interval '14 days' AND market = ${market} AND state = 'open') AS people`,
    ]);
    return { asked: [...orders.map(orderAsked), ...wishes].sort((a, b) => b.at.localeCompare(a.at)), peopleLately: lately.people };
  },

  async create(body: CreateWishBody, userId: string | null | undefined): Promise<Asked> {
    const by = await member(userId);
    const offer = offerFor(body.game, await leftNow(), (await daySettings()).store);
    if (!offer.kind) throw new ValidationError(offer.says, { field: 'game' });
    const market = body.market === null ? null : (await marketsService.list()).find((m) => m.code === body.market);
    if (market === undefined) throw new NotFoundError('Country not found');
    if (offer.words && (body.about ?? '').length < 3) throw new ValidationError('Say in a few words what it should be about.', { field: 'about' });
    if (offer.kind === 'questions') {
      // A country's questions for the solo games are for its players alone.
      if (market && body.game === 'daily-challenges') return orderAsked({ ...(await countryOrders.createLocal(market.code, { about: body.about!, count: body.amount, difficulty: body.difficulty }, userId)), market: market.code });
      const order = await countryOrders.create(market?.code ?? null, { about: body.about!, game: offer.order!, count: body.amount, difficulty: body.difficulty, ...(body.categoryId && { categoryId: body.categoryId }) }, userId);
      return orderAsked({ ...order, market: market?.code ?? null });
    }
    if (!offer.amounts.includes(body.amount)) throw new ValidationError(`Choose ${offer.amounts.join(', ')} ${offer.unit[1]}.`, { field: 'amount' });
    if (offer.kind === 'days') {
      const place = market && offer.markets!.find((m) => m.market === market.code);
      if (!market) throw new ValidationError('Choose a country.', { field: 'market' });
      // Beside days of its own a country has boards and still too few for a wish; otherwise there is nothing about it.
      const ownDays = body.game === GRID_DAILY_GAME && (await countriesOn(sql, false)).some((c) => c.market === market.code);
      if (!place) throw new ValidationError(ownDays ? tooFewBoards(0, market.name) : `There is nothing about ${market.name} in this game yet.`, { field: 'market' });
      if (place.left !== null && place.left < body.amount) throw new ValidationError(ownDays ? tooFewBoards(place.left, market.name) : `Only ${place.left} ${place.left === 1 ? 'is' : 'are'} left for ${market.name}.`, { field: 'amount' });
    }
    const [row] = await sql<Array<{ id: string }>>`
      INSERT INTO harness.day_wishes (game, market, about, amount, requested_by) VALUES (${body.game}, ${market?.code ?? null}, ${offer.words ? body.about! : ''}, ${body.amount}, ${by}) RETURNING id`;
    await note(`${by} asked for ${body.amount} ${offer.unit[body.amount === 1 ? 0 : 1]} in ${body.game}${market ? ` for ${market.name}` : ''}${offer.words ? `: ${body.about}` : ''}`);
    leftCache.clear();
    startMaker(body.game, by);
    return (await wishesAsked(await wishRows(row!.id)))[0]!;
  },

  /** Nothing more is made for it. What is in the game already stays. */
  async cancel(id: string, userId: string | null | undefined): Promise<Asked> {
    const by = await member(userId);
    const order = await countryOrders.find(id);
    if (order) return orderAsked({ ...(await countryOrders.cancel(null, id, userId)), market: order.market });
    const [wish] = await wishRows(id);
    if (!wish) throw new NotFoundError('There is no such wish');
    if ((await wishesAsked([wish]))[0]!.status === 'done' || wish.state === 'cancelled') throw new ConflictError('This is already finished or cancelled.');
    await sql.begin(async (t) => {
      const tx = t as unknown as Db;
      // Before anything else is changed: a run may be putting its days into the game right now.
      if (wish.game === 'grid-daily' && (await releaseGridWish(tx, id)) >= wish.amount) throw new ConflictError('It has just gone into the game, so it cannot be cancelled any more.');
      const [open] = await tx`UPDATE harness.day_wishes SET state = 'cancelled', cancelled_at = now() WHERE id = ${id} AND state = 'open' RETURNING id`;
      if (!open) throw new ConflictError('This is already finished or cancelled.');
      const def = DRAWN_GAMES[wish.game as DrawnGame];
      // Its days that are not made yet belong to everybody again.
      if (def) await tx.unsafe(`DELETE FROM harness.day_wish_days d WHERE d.wish_id = $1 AND NOT EXISTS (SELECT 1 FROM public.${def.table} t WHERE t.day = d.day)`, [id]);
      await tx`UPDATE harness.jobs SET status = 'cancelled', finished_at = now(), error = ${`cancelled by ${by}`}, lease_owner = NULL, lease_token = NULL, lease_until = NULL
                WHERE kind = 'round_plan' AND input->>'wish' = ${id} AND status IN ('queued', 'running')`;
    }).catch((err: unknown) => {
      if ((err as { code?: string }).code === LOCK_TIMEOUT) throw new ConflictError('Its days are being made right now, so it is not cancelled yet. Try again in a minute.');
      throw err;
    });
    leftCache.clear();
    await note(`${by} cancelled what was asked for in ${wish.game}${wish.about ? `: ${wish.about}` : ''}`);
    return (await wishesAsked(await wishRows(id)))[0]!;
  },
};
