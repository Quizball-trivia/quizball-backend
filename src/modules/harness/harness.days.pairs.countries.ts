import { randomInt } from 'node:crypto';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { countryDailySwitches, switchesOf } from '../daily/daily.countries.settings.js';
import { addDays, releaseDay } from '../daily/daily.calendar.js';
import { sharedPlayerCalendar } from '../shared-player-daily/shared-player-daily.days.js';
import { homePairsSchema, type HomePairs } from '../shared-player-daily/shared-player-daily.countries.js';
import { SHARED_PLAYER_GAME } from '../shared-player-daily/shared-player-daily.service.js';
import { clubPairKey, contentHash } from '../wordgame-daily/wordgame-daily.seed.js';
import { DAYS_PER_ROUND, daysApart, pacer, seeded, type DayMaker, type MadeDay } from './harness.days.facts.js';
import { takeOutCountryDay } from './harness.days.out.js';
import { abandon, handToJudge, nextStep, turnedDown, type NextStep } from './harness.days.judge.js';
import { EASY_CHANCE, EASY_REST_DAYS, EASY_START, isFrom, pairItem, pairItems, pairsNow, pairsWrongNow, SHARED_PLAYER, whoCounts, type PairOption, type ShownPair } from './harness.days.pairs.js';
import { PLACES } from './harness.wishes.days.js';

// The pairs of a country in Played for Both (daily_country_days): beside each coming day of the world a few pairs with a club of the
// country, in the first places, where the easy pairs stand. The other pairs stay the world's own of that very day and are not stored
// again: the country's day names the version of the world's day it was made beside. When that one is changed before it opens, the
// pairs are put beside the new one here, or made again when they do not go with it.
//
// Made from the same facts and by the same rules as the world's pairs, and read by the Day Judge like them (one reading for a country).
// And held against the facts every night like them (holdCountryPairs): a day with a mistake is taken out, or made anew.

type Db = typeof sql;

/** How many pairs of a day are the country's, unless `local-content.places.shared-player` says otherwise. Never more than there are easy places. */
const HOME_PAIRS = 2;
/** A pair rests this long in a country's days, on both sides of a day, and as long after the world had it. The country's stock is small. */
const REST_DAYS = EASY_REST_DAYS;
const CLUB_REST_DAYS = 2;
/** Every two of them are tried together in every place. */
const MOST_LOOKED_AT = 80;
const SCHEDULE = 'schedule';
export const readingOf = (market: string): string => `${SHARED_PLAYER_GAME}:${market}`;

/** A pair of the world's day: its clubs, its best known answers, and how likely it is solved. */
export interface WorldPair { a: string; b: string; stars: readonly string[]; ease?: number; /** With a club of the country: it counts as one of the country's, and stays. */ home?: boolean }
interface WorldDay { day: string; version: number; release: string; pairs: WorldPair[] }
export interface HomePlace { at: number; option: PairOption }

/**
 * How much more often a pair with a club of their country is solved by its players than by everybody (log odds). Measured on 151
 * answers of players from Turkey to 42 such pairs until 31 December 2026: 67 of 100 right, and 28 of 100 by the others; that is
 * 1.6, and with so few answers less is counted on. So a pair that is hard for the world can be an easy one here.
 */
const AT_HOME = 1;
/** Pure: the chance that a player of the country solves it. */
export const easeAtHome = (ease: number): number => 1 / (1 + Math.exp(-(Math.log(ease / (1 - ease)) + AT_HOME)));

const starsOf = (o: PairOption) => o.best.slice(0, 3);
/** Pure: whether a pair goes with the others of a day: no club and none of the best answers twice. */
const goesWith = (clubs: readonly string[], stars: readonly string[], others: readonly WorldPair[]): boolean =>
  others.every((w) => !clubs.includes(w.a) && !clubs.includes(w.b) && !w.stars.some((p) => stars.includes(p)));

/**
 * Pure: the pairs of a country that a day still needs to have `count` of them among its easy ones, and the places they take. Easy means here: for its own players. The level of
 * the day stays: a pair takes the place of one about as easy. Fewer when not enough go with the day, and none at all rather than one that does not. `kept`: pairs that were
 * read for this day already.
 */
export async function homePlaces(day: string, world: readonly WorldPair[], options: readonly PairOption[], shown: readonly ShownPair[], count: number, seed: number, kept: ReadonlySet<string> = new Set(), turn: () => Promise<void> = pacer()): Promise<HomePlace[]> {
  const random = seeded(seed);
  const known = new Set<string>();
  const resting = new Set<string>();
  const clubsNear = new Set<string>();
  for (const s of shown) {
    const key = clubPairKey(s.a, s.b);
    known.add(key);
    const gap = Math.abs(daysApart(s.day, day));
    if (gap < REST_DAYS) resting.add(key);
    if (s.home === true && gap < CLUB_REST_DAYS) clubsNear.add(s.a).add(s.b);
  }
  await turn();
  const today = new Set(world.map((w) => clubPairKey(w.a, w.b)));
  const free = options.map((o) => ({ o, ease: easeAtHome(o.ease) })).filter(({ o, ease }) => ease >= EASY_CHANCE && !today.has(o.key) && !resting.has(o.key)).map(({ o, ease }) => ({
    o, ease,
    likes: (kept.has(o.key) ? 10 : 0) - (known.has(o.key) ? 0.3 : 0) + 0.05 * random()
      - 0.1 * [o.a.key, o.b.key].filter((c) => clubsNear.has(c)).length,
  })).sort((x, y) => y.likes - x.likes).slice(0, MOST_LOOKED_AT);
  const easy = Array.from({ length: EASY_START }, (_, i) => i).filter((i) => !world[i]!.home);
  const wanted = Math.min(easy.length, count - (EASY_START - easy.length));
  const usual = free.length ? free.reduce((n, f) => n + f.ease, 0) / free.length : 0;
  const score = (f: (typeof free)[number], at: number) => f.likes - Math.abs(f.ease - (world[at]!.ease ?? usual));
  let best: { score: number; places: HomePlace[] } | null = null;
  const fits = (chosen: readonly HomePlace[], places: readonly number[]) => {
    const others = [...world.filter((_, i) => !places.includes(i)), ...chosen.map(({ option: o }) => ({ a: o.a.key, b: o.b.key, stars: starsOf(o) }))];
    return free.filter((f) => !chosen.some((c) => c.option === f.o) && goesWith([f.o.a.key, f.o.b.key], starsOf(f.o), others));
  };
  const look = (chosen: HomePlace[], sum: number, places: readonly number[]): void => {
    if (chosen.length === places.length) { if (!best || sum > best.score) best = { score: sum, places: chosen }; return; }
    const at = places[chosen.length]!;
    for (const f of fits(chosen, places)) look([...chosen, { at, option: f.o }], sum + score(f, at), places);
  };
  // A game server runs this: after every first pair the others have their turn.
  for (let n = wanted; n > 0 && !best; n -= 1) {
    for (const places of combinations(easy, n)) {
      for (const f of fits([], places)) { look([{ at: places[0]!, option: f.o }], score(f, places[0]!), places); await turn(); }
    }
  }
  return best ? (best as { places: HomePlace[] }).places.sort((x, y) => x.at - y.at) : [];
}
const combinations = (from: readonly number[], n: number): number[][] =>
  (n === 0 ? [[]] : from.flatMap((x, i) => combinations(from.slice(i + 1), n - 1).map((rest) => [x, ...rest])));

/** Pure: whether the pairs of a stored day still go with the world's day as it is now. */
export function stillFits(home: HomePairs, world: Pick<WorldDay, 'release' | 'pairs'>): boolean {
  if (home.release !== world.release) return false;
  const others = world.pairs.filter((_, i) => !home.pairs.some((p) => p.at === i));
  const keys = new Set(world.pairs.map((w) => clubPairKey(w.a, w.b)));
  return home.pairs.every(({ pair }) => !keys.has(clubPairKey(pair.a.key, pair.b.key)) && goesWith([pair.a.key, pair.b.key], pair.accepted.slice(0, 3), others));
}

const versionOf = (market: string, content: HomePairs): number => contentHash({ market, ...content });

interface Settings { store: boolean; judge: boolean; ahead: number; count: number; markets: string[] }
/** What HQ and the owner have switched on, held to the end of the transaction. */
async function settings(tx: Db): Promise<Settings> {
  const rows = await tx<Array<{ key: string; value: unknown }>>`SELECT key, value FROM harness.policies WHERE key LIKE 'local-content.%' OR key IN ('days.shared-player.store', 'days.shared-player.judge', 'days.shared-player.ahead') ORDER BY key FOR SHARE`;
  const value = (key: string) => rows.find((r) => r.key === key)?.value;
  const { games, markets } = switchesOf(rows);
  const ahead = value('days.shared-player.ahead');
  const count = value('local-content.places.shared-player');
  return {
    store: value('days.shared-player.store') === true, judge: value('days.shared-player.judge') !== false,
    ahead: typeof ahead === 'number' && ahead >= 0 ? Math.min(90, Math.trunc(ahead)) : SHARED_PLAYER.ahead,
    count: typeof count === 'number' && Number.isInteger(count) && count > 0 ? Math.min(EASY_START, count) : HOME_PAIRS,
    markets: games.has(SHARED_PLAYER_GAME) ? Object.keys(PLACES).filter((m) => PLACES[m]!.clubs.length > 0 && markets.has(m)) : [],
  };
}

async function lock(tx: Db): Promise<void> {
  await tx`SET LOCAL lock_timeout = '5s'`;
  await tx`SET LOCAL statement_timeout = '30s'`;
  // The world's days change under the same lock (harness.days.drawn.ts, scripts/wordgames-seed-days.ts).
  await tx`SELECT pg_advisory_xact_lock(hashtext(${SHARED_PLAYER.lock}))`;
}

const worldDays = async (tx: Db, today: string, ahead: number): Promise<WorldDay[]> => (await tx<Array<Omit<WorldDay, 'version'> & { version: string }>>`
  SELECT d.day::text AS day, d.content_version::text AS version, d.pairs->>'release' AS release,
         (SELECT jsonb_agg(jsonb_build_object('a', p->'a'->>'key', 'b', p->'b'->>'key', 'stars', jsonb_path_query_array(p, '$.accepted[0 to 2]')) ORDER BY n) FROM jsonb_array_elements(d.pairs->'pairs') WITH ORDINALITY AS x (p, n)) AS pairs
    FROM shared_player_days d WHERE d.day > ${today}::date AND d.day <= ${addDays(today, ahead)}::date ORDER BY d.day`).map((d) => ({ ...d, version: Number(d.version) }));

/** What a country's coming days hold, and which of them need work. Puts those that still go with a changed world's day beside it. */
async function look(tx: Db, market: string, world: readonly WorldDay[], today: string): Promise<string[]> {
  const stored = await tx<Array<{ day: string; content: unknown; out: boolean }>>`SELECT day::text AS day, content, out_at IS NOT NULL AS out FROM daily_country_days WHERE game = ${SHARED_PLAYER_GAME} AND market = ${market} AND day > ${today}::date FOR UPDATE`;
  const missing: string[] = [];
  for (const w of world) {
    const row = stored.find((s) => s.day === w.day);
    if (!row) { missing.push(w.day); continue; }
    // Taken out by a person: that is their word for this day.
    if (row.out) continue;
    const { beside, ...home } = homePairsSchema.safeParse(row.content).data ?? {} as Partial<HomePairs>;
    if (home.world === w.version && !beside) continue;
    if (home.world !== undefined && stillFits(home as HomePairs, w)) {
      const content = { ...home as HomePairs, world: w.version };
      await tx`UPDATE daily_country_days SET content = ${tx.json(content as never)}, content_version = ${versionOf(market, content)} WHERE game = ${SHARED_PLAYER_GAME} AND market = ${market} AND day = ${w.day}::date`;
      continue;
    }
    await tx`DELETE FROM daily_country_days WHERE game = ${SHARED_PLAYER_GAME} AND market = ${market} AND day = ${w.day}::date`;
    missing.push(w.day);
  }
  return missing;
}

/** The pairs players reported in a country's day and both checkers called wrong. They are asked in no country again, as long as nobody says otherwise. */
const calledWrong = async (tx: Db): Promise<string[]> => (await tx<Array<{ key: string }>>`
  SELECT DISTINCT least(p->'pair'->'a'->>'key', p->'pair'->'b'->>'key') || '|' || greatest(p->'pair'->'a'->>'key', p->'pair'->'b'->>'key') AS key
    FROM harness.report_items i JOIN daily_country_days d ON d.game = i.game AND i.item_id LIKE d.day::text || ':' || d.market || ':%'
    CROSS JOIN LATERAL jsonb_array_elements(d.content->'pairs') AS p
   WHERE i.game = ${SHARED_PLAYER_GAME} AND i.shelf = 'days' AND i.state = 'out' AND i.item_id = d.day::text || ':' || d.market || ':' || (p->>'at')`).map((r) => r.key);

const event = (tx: Db, message: string) => tx`INSERT INTO harness.events (type, level, message) VALUES ('day_build', 'info', ${message.slice(0, 1000)})`;
const labelOf = (market: string) => `${SHARED_PLAYER.label}, ${market.toUpperCase()}`;
const pairsOf = (content: object) => homePairsSchema.parse(content).pairs.map((p) => p.pair);
/** What the Day Judge's steps ask of a maker. A reading counts for the world's days as they were when it was given out. */
const makerOf = (market: string): DayMaker => ({ ...SHARED_PLAYER, label: labelOf(market), items: (tx, rows) => pairItems(tx, rows, pairsOf) });

/** Stores days beside the world's days they were made beside. One whose world's day is another one by now is left for the next round. */
async function put(tx: Db, market: string, rows: readonly MadeDay[], today: string, by: string): Promise<string[]> {
  const added: string[] = [];
  for (const r of rows) {
    const content = homePairsSchema.parse(r.content);
    const [ok] = await tx<Array<{ day: string }>>`
      INSERT INTO daily_country_days (game, market, day, number, content_version, content)
      SELECT ${SHARED_PLAYER_GAME}, ${market}, d.day, ${r.number}, ${r.contentVersion}, ${tx.json(content as never)} FROM shared_player_days d WHERE d.day = ${r.day}::date AND d.day > ${today}::date AND d.content_version = ${content.world}
      ON CONFLICT DO NOTHING RETURNING day::text AS day`;
    if (ok) added.push(ok.day);
  }
  if (added.length) await event(tx, `${labelOf(market)}: ${added.length} day${added.length === 1 ? '' : 's'} with pairs of the country (${added[0]}${added.length > 1 ? ` to ${added[added.length - 1]}` : ''}), asked by ${by}`);
  return added;
}

/** Until when the schedule leaves a country alone: every try reads the facts of thousands of footballers. */
const restsUntil = new Map<string, number>();
export const forgetRests = (): void => restsUntil.clear();

async function build(market: string, by: string, now: Date, seedOf: () => number): Promise<string[]> {
  const key = readingOf(market);
  const today = releaseDay(now);
  const maker = makerOf(market);
  const allowed = async (tx: Db) => { const s = await settings(tx); return s.store && s.markets.includes(market) ? s : null; };
  const plan = await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await lock(tx);
    const s = await allowed(tx);
    if (!s) { await abandon(tx, key); return { added: [] as string[], make: null }; }
    const world = await worldDays(tx, today, s.ahead);
    const missing = await look(tx, market, world, today);
    if (missing.length === 0) return { added: [], make: null };
    const rest = { world, count: s.count };
    // What was turned down for the world's days is no better in a country's.
    const avoid = async (more: Iterable<string> = []) => new Set([...more, ...await turnedDown(tx, SHARED_PLAYER_GAME, SHARED_PLAYER), ...await calledWrong(tx)]);
    if (!s.judge) return { added: [], make: { days: missing, avoid: await avoid(), kept: new Map(), seen: '', ...rest } };
    const next = await nextStep(tx, key, maker, missing, today);
    return { added: await put(tx, market, next.store, today, by), make: next.make && { ...next.make, avoid: await avoid(next.make.avoid), ...rest } };
  }) as { added: string[]; make: (NonNullable<NextStep['make']> & { world: WorldDay[]; count: number }) | null };
  if (!plan.make || (by === SCHEDULE && now.getTime() < (restsUntil.get(market) ?? 0))) return plan.added;

  const { make } = plan;
  const { shown, version, pidOf, idOf, options, chance, club, rooms } = await pairsNow(sql, today);
  const place = PLACES[market]!;
  const ofPlace = (key: string) => { const c = club(key); return c !== undefined && isFrom(c, place); };
  const home = options.filter((o) => (isFrom(o.a, place) || isFrom(o.b, place)) && !make.avoid.has(o.key) && !rooms.has(o.key));
  // The world's day may have been made from an older list of footballers: a pair whose best answers are not all in it cannot be answered there.
  const inRelease = new Map<string, Set<string>>();
  for (const older of new Set(make.world.map((w) => w.release))) {
    inRelease.set(older, new Set((await sql<Array<{ pid: string }>>`
      SELECT pid FROM wordgame_players WHERE release_id = ${older} AND pid = ANY(${sql.array([...new Set(home.flatMap((o) => o.best))])}::text[])`).map((r) => r.pid)));
  }
  const turn = pacer();
  const chosen: Array<{ world: WorldDay; places: HomePlace[] }> = [];
  for (const day of make.days.slice(0, DAYS_PER_ROUND)) {
    const world = make.world.find((w) => w.day === day)!;
    await turn();
    // What this very day held before does not stand in its own way.
    const others = shown.filter((s) => !(s.home && s.day === day));
    const known = inRelease.get(world.release)!;
    const places = await homePlaces(day, world.pairs.map((w) => ({ ...w, ease: chance(w.a, w.b), home: ofPlace(w.a) || ofPlace(w.b) })), home.filter((o) => o.best.every((p) => known.has(p))), others, make.count, seedOf(), make.kept.get(day)?.keys, turn);
    if (places.length === 0) continue;
    chosen.push({ world, places });
    for (const { option: o } of places) shown.push({ day, a: o.a.key, b: o.b.key, stars: o.best.slice(0, 2), home: true });
  }
  if (chosen.length < Math.min(make.days.length, DAYS_PER_ROUND)) restsUntil.set(market, Date.parse(`${addDays(today, 1)}T03:00:00Z`));
  if (chosen.length === 0) return plan.added;
  const rows: MadeDay[] = [];
  // Judged by the names of the world's day they stand in.
  for (const release of new Set(chosen.map((c) => c.world.release))) {
    const mine = chosen.filter((c) => c.world.release === release);
    const counts = await whoCounts(sql, mine.flatMap((c) => c.places.map((p) => p.option)), { release, version, pidOf, idOf });
    for (const { world, places } of mine) {
      const content = homePairsSchema.safeParse({ release, world: world.version, pairs: places.map(({ at, option }) => ({ at, pair: pairItem(world.day, release, option, counts.get(option.key) ?? new Map()) })) }).data;
      if (content) rows.push({ day: world.day, number: sharedPlayerCalendar.dayNumber(world.day), contentVersion: versionOf(market, content), content });
    }
  }
  rows.sort((a, b) => (a.day < b.day ? -1 : 1));
  const items = await maker.items(sql, rows);
  const more = await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await lock(tx);
    const s = await allowed(tx);
    if (!s) return [];
    // Somebody made some of them meanwhile: the next round goes on from there.
    const missing = new Set(await look(tx, market, await worldDays(tx, today, s.ahead), today));
    if (rows.some((r) => !missing.has(r.day))) return [];
    return put(tx, market, s.judge ? await handToJudge(tx, key, today, rows, items, make, { input: { game: SHARED_PLAYER_GAME, market } }) : rows, today, by);
  }) as string[];
  return [...plan.added, ...more];
}

/** Switched off, and nothing was left with the judge: not even that is looked up again. */
let nothingOpen = false;
/** Adds the missing days of every country that is on. Returns the days each got. A day that has opened is never changed. */
export async function buildCountryPairs(by: string, now: Date = new Date(), seedOf: () => number = () => randomInt(0, 2 ** 32)): Promise<Record<string, string[]>> {
  const { games, markets } = await countryDailySwitches.get();
  const on = games.has(SHARED_PLAYER_GAME) ? Object.keys(PLACES).filter((m) => PLACES[m]!.clubs.length > 0 && markets.has(m)) : [];
  if (on.length === 0 && nothingOpen) return {};
  // What a country still had with the judge when it was switched off must not appear when it is on again.
  const open = await sql<Array<{ game: string }>>`SELECT game FROM harness.day_readings WHERE status = 'reading' AND starts_with(game, ${readingOf('')})`;
  nothingOpen = on.length === 0 && open.length === 0;
  const got: Record<string, string[]> = {};
  for (const market of new Set([...on, ...open.map((o) => o.game.slice(readingOf('').length))])) {
    const days = await build(market, by, now, seedOf).catch((err: unknown) => { logger.error({ err, market }, 'Pairs of a country could not be made'); return []; });
    if (days.length) got[market] = days;
  }
  return got;
}

/**
 * Holds the countries' pairs against the facts of today: those of the coming days, and of the two that players can start now (today's, and
 * yesterday's without an account). A day with a mistake is taken out or made anew (takeOutCountryDay). When more than `most` are called
 * wrong at once, it is the facts that are wrong: then nothing changes. Null: nothing is switched on.
 */
export async function holdCountryPairs(most: number, now: Date = new Date()): Promise<{ days: number; wrong: number; stopped: boolean } | null> {
  const { games, markets } = await countryDailySwitches.get();
  if (!games.has(SHARED_PLAYER_GAME) || markets.size === 0) return null;
  const { rows, wrong } = await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await tx`SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '30s', true), set_config('idle_in_transaction_session_timeout', '60s', true)`;
    const stored = await tx<Array<{ market: string; day: string; version: string; content: object }>>`
      SELECT market, day::text AS day, content_version::text AS version, content FROM daily_country_days
       WHERE game = ${SHARED_PLAYER_GAME} AND out_at IS NULL AND day >= ${addDays(releaseDay(now), -1)}::date ORDER BY day, market`;
    const held = stored.length ? await pairsWrongNow(tx, stored.map((r) => ({ day: `${r.market} ${r.day}`, content: r.content })), pairsOf) : { wrong: new Map<string, string[]>() };
    return { rows: stored, wrong: held.wrong };
  }) as { rows: Array<{ market: string; day: string; version: string }>; wrong: ReadonlyMap<string, string[]> };
  const bad = rows.filter((r) => wrong.has(`${r.market} ${r.day}`));
  if (bad.length > most) {
    await event(sql, `${SHARED_PLAYER.label}, countries: the facts call ${bad.length} days wrong at once, more than ${most}. None was changed: a person has to look at the facts first`);
    return { days: rows.length, wrong: bad.length, stopped: true };
  }
  if (bad.length > 0) {
    await sql.begin(async (t) => {
      const tx = t as unknown as Db;
      await lock(tx);
      const s = await settings(tx);
      if (!s.store) return;
      for (const { market, day, version } of bad) {
        // Made again since it was read: the next night looks at the new one.
        const [same] = await tx`SELECT 1 FROM daily_country_days WHERE game = ${SHARED_PLAYER_GAME} AND market = ${market} AND day = ${day}::date AND content_version = ${version}::bigint FOR UPDATE`;
        if (same && (await takeOutCountryDay(tx, { game: SHARED_PLAYER_GAME, market, day }, `${wrong.get(`${market} ${day}`)!.join('. ')}.`)) === 'again') restsUntil.delete(market);
      }
    });
  }
  return { days: rows.length, wrong: bad.length, stopped: false };
}
