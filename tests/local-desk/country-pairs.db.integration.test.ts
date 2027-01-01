import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import 'express-async-errors';
import express from 'express';
import postgres from 'postgres';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';
import { closeServer, listenOnLoopback } from '../http/loopback-server.js';
import { throwaway } from './desk-line.js';

// Played for Both with two pairs of the player's country: who makes them, who gets them, that the other eight are the world's of the
// same day, that no answer of an open day reaches a player without an account, and that the season cup does what the owner said.
// Real PostgreSQL with every migration, invented football. The country is Spain here: the invented clubs have some there.

const url = process.env.COUNTRY_PAIRS_TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = throwaway(url);
vi.mock('../../src/modules/harness/harness.days.places.js', async (real) => {
  const { inventedPlaces, word } = await import('../hq/daily-makers.fixtures.js');
  const places = inventedPlaces(await real<typeof import('../../src/modules/harness/harness.days.places.js')>());
  // A few clubs are of the country, as in life; the other invented Spanish ones play in Italy here.
  const spanish = new Set([1, 4, 10, 13, 19, 28, 31, 37].map((i) => `club:${word(i).toLowerCase()}-fc`));
  return { ...places, countryOf: (ref: string) => { const place = places.countryOf(ref); return place === 'es' && !spanish.has(ref) ? 'it' : place; } };
});
vi.mock('../../src/http/middleware/auth.js', () => {
  const read = (req: { headers: Record<string, string>; user?: unknown }, _res: unknown, next: () => void) => {
    if (req.headers['x-test-user']) req.user = { id: req.headers['x-test-user'], role: 'user', country: req.headers['x-test-country'] ?? null };
    next();
  };
  return { authMiddleware: read, optionalAuthMiddleware: read };
});
vi.mock('../../src/http/middleware/guest-http-budget.js', () => { const pass = (_q: unknown, _s: unknown, next: () => void) => next(); return { guestHttpBudget: () => pass, requireGuestHttpEnabled: pass }; });
vi.mock('../../src/modules/guest/guest.middleware.js', () => ({ guestAuthMiddleware: (req: { headers: Record<string, string>; guest?: unknown }, _res: unknown, next: () => void) => { req.guest = { id: req.headers['x-test-guest'] }; next(); } }));
vi.mock('../../src/http/client-ip.js', async (orig) => ({ ...(await orig<object>()), resolveTrustedClientIp: (req: { headers: Record<string, string> }) => req.headers['x-test-ip'] }));

// Loaded from here on: what stands above would open the database before its name is set.
const { sql, disconnectDb } = await import('../../src/db/index.js');
const { neverPlayedFor, RELEASE, storeCareers, storeUniverse, text, universe } = await import('../hq/daily-makers.fixtures.js');
const { sharedPlayerDailyRoutes } = await import('../../src/http/routes/shared-player-daily.routes.js');
const { localContentRoutes } = await import('../../src/http/routes/local-content.routes.js');
const { errorHandler } = await import('../../src/http/middleware/error-handler.js');
const { composePairs, homePairsSchema, sharedPlayerCountries, sweepSharedPlayerDaily } = await import('../../src/modules/shared-player-daily/shared-player-daily.countries.js');
const { indexDay, sharedPlayerDailyContent } = await import('../../src/modules/shared-player-daily/shared-player-daily.service.js');
const { countryDailySwitches, cupRuleIn, switchesOf } = await import('../../src/modules/daily/daily.countries.settings.js');
const { correctCountryDays, lookAtCountryDays, takeOutCountryDay } = await import('../../src/modules/harness/harness.days.out.js');
const { hurtDays } = await import('../../src/modules/harness/harness.days.hurt.js');
const { seedDays } = await import('../../src/modules/wordgame-daily/wordgame-daily.seed.js');
const { buildCountryPairs, forgetRests, HELD_PAIRS, homePlaces, readingOf } = await import('../../src/modules/harness/harness.days.pairs.countries.js');
const { sharedPlayerRows } = await import('../../src/modules/harness/harness.days.pairs.js');
const { drawnDays } = await import('../../src/modules/harness/harness.days.drawn.js');
const { countryOf } = await import('../../src/modules/harness/harness.days.places.js');
const { contentHash, clubPairKey } = await import('../../src/modules/wordgame-daily/wordgame-daily.seed.js');
const { CONTENT_REFRESH_MS } = await import('../../src/modules/wordgame-daily/wordgame-daily.shared.js');
const { releaseDay } = await import('../../src/modules/daily/daily.calendar.js');
const { readSeason } = await import('../../src/modules/season-awards/season-awards.sources.js');

type HomePairs = import('../../src/modules/shared-player-daily/shared-player-daily.countries.js').HomePairs;
type Pack = import('../../src/modules/room/games/shared-player/shared-player.engine.js').SharedPlayerPack;
const server = express().use(express.json()).use('/p', sharedPlayerDailyRoutes).use('/local', localContentRoutes).use(errorHandler as never);
/** On an address of this Mac alone: another program can hold the same port on the others. */
let app: Server;
const u = universe(40, 900);
const IP = { ES: '88.0.0.1', GE: '188.169.0.1' } as const;
const policy = (key: string, value: unknown) => sql`INSERT INTO harness.policies (key, value) VALUES (${key}, ${sql.json(value as never)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
const switches = async (values: Record<string, unknown>) => {
  for (const [key, value] of Object.entries(values)) { if (value === undefined) await sql`DELETE FROM harness.policies WHERE key = ${`local-content.${key}`}`; else await policy(`local-content.${key}`, value); }
  countryDailySwitches.forget(); await countryDailySwitches.get();
};
const ON = { on: true, 'game.shared-player.on': true, 'game.shared-player.cup': 'counts', 'market.es.on': true, 'market.ge.on': true };
const forget = () => { sharedPlayerDailyContent.invalidate(); sharedPlayerCountries.refresh(); };

describe('the owner has to say how a country\'s day counts for the cup', () => {
  const rows = (cup?: unknown) => [{ key: 'local-content.on', value: true }, { key: 'local-content.market.es.on', value: true }, { key: 'local-content.game.grid-daily.on', value: true }, { key: 'local-content.game.shared-player.on', value: true }, ...(cup === undefined ? [] : [{ key: 'local-content.game.shared-player.cup', value: cup }])];
  it('not said, or anything but the two words: the game cannot be switched on; a game without a cup needs no word', () => {
    for (const cup of [undefined, null, true, '', 'yes', 'Counts']) expect([...switchesOf(rows(cup)).games], String(cup)).toEqual(['grid-daily']);
    for (const cup of ['counts', 'apart']) expect([...switchesOf(rows(cup)).games].sort()).toEqual(['grid-daily', 'shared-player']);
  });
  it('a season is added up by the word it was played under, whatever was said since', () => {
    expect(cupRuleIn(4, 'counts', undefined)).toBe('counts');
    const until = { 4: 'counts', 6: 'apart' };
    expect([3, 4, 5, 6, 7].map((season) => cupRuleIn(season, null, until))).toEqual(['counts', 'counts', 'apart', 'apart', null]);
  });
});

describe.skipIf(!url)('Played for Both with pairs of the player\'s country', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    expect((await sql`SELECT current_database() AS name`)[0]!.name).toBe(new URL(url!).pathname.slice(1));
    const own = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => undefined, connection: { session_replication_role: 'replica' } as never });
    try { await storeUniverse(own, u); await storeCareers(own, u, []); } finally { await own.end(); }
  }, 120_000);
  beforeAll(async () => { app = await listenOnLoopback(server); });
  afterAll(async () => { await closeServer(app); await disconnectDb(); });
  const empty = async () => {
    await sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      for (const t of ['daily_country_days', 'shared_player_runs', 'shared_player_days', 'harness.day_readings', 'harness.jobs', 'harness.day_wish_days', 'harness.day_wishes']) await tx.unsafe(`DELETE FROM ${t}`);
      await tx`DELETE FROM room_pool WHERE game = 'shared_player'`;
    });
    forget(); forgetRests();
  };

  describe('making them', () => {
    const NOW = new Date('2027-03-01T15:00:00Z');
    /** One whose four coming days all have room for two pairs of the country. */
    const SEED = 1;
    const side = (c: (typeof u.clubs)[number]) => ({ key: c.key, label: text(c.name), crest: `club:${c.name}` });
    const first = { release: RELEASE, pairs: Array.from({ length: 10 }, (_, i) => ({ id: `invented-${i}`, release: RELEASE, a: side(u.clubs[i * 2]!), b: side(u.clubs[i * 2 + 1]!), accepted: u.players.slice(0, 3).map((p) => p.id), examples: 3 })) };
    const rooms = Array.from({ length: 10 }, (_, i) => ({ id: `room-${i}`, release: RELEASE, a: side(u.clubs[20 + i * 2]!), b: side(u.clubs[21 + i * 2]!), accepted: u.players.slice(0, 3).map((p) => p.id), examples: 3 }));
    const world = () => sql<Array<{ day: string; version: string; pairs: Pack }>>`SELECT day::text AS day, content_version::text AS version, pairs FROM shared_player_days ORDER BY day`;
    const homes = async () => (await sql<Array<{ market: string; day: string; version: string; content: HomePairs }>>`SELECT market, day::text AS day, content_version::text AS version, content FROM daily_country_days WHERE game = 'shared-player' ORDER BY day`).map((r) => ({ ...r, content: homePairsSchema.parse(r.content) }));
    const keyOf = (p: { a: { key: string }; b: { key: string } }) => clubPairKey(p.a.key, p.b.key);
    const isHome = (p: { a: { crest: string; key: string }; b: { key: string } }) => [p.a.key, p.b.key].some((k) => countryOf(`club:${k}`) === 'es');
    const build = () => buildCountryPairs('test', NOW, () => 11);
    const reorder = (d: { day: string; pairs: Pack }, by: (a: Pack['pairs'][number], b: Pack['pairs'][number]) => number) => {
      const pack_ = { ...d.pairs, pairs: [...d.pairs.pairs].sort(by) };
      return sql`UPDATE shared_player_days SET pairs = ${sql.json(pack_ as never)}, content_version = ${contentHash(pack_)} WHERE day = ${d.day}`;
    };
    beforeEach(async () => {
      await empty();
      // Every club has a reviewed pair somewhere: only those are asked.
      await sql`INSERT INTO shared_player_days (day, number, content_version, pairs) VALUES ('2027-02-01', 119, 1, ${sql.json(first as never)})`;
      for (const [i, p] of rooms.entries()) await sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload) VALUES ('shared_player', ${`r${i}`}, 'easy', ${`fp-${i}`}, ${sql.json(p as never)})`;
      await policy('days.shared-player.store', true); await policy('days.shared-player.ahead', 4); await policy('days.shared-player.judge', false);
      // Always the same invented days.
      const made = await sharedPlayerRows(sql, [0, 1, 2, 3, 4].map((n) => `2027-03-0${n + 1}`), '2027-03-01', () => SEED);
      for (const d of made) await sql`INSERT INTO shared_player_days (day, number, content_version, pairs) VALUES (${d.day}, ${d.number}, ${d.contentVersion}, ${sql.json(d.content as never)})`;
      expect(made).toHaveLength(5);
      // The easy places of the world's days hold none of the country, but where a test wants it.
      for (const d of await world()) await reorder(d, (a, b) => Number(isHome(a)) - Number(isHome(b)));
      await switches(ON);
    });

    it('nothing while a switch is off or the owner has not said how it counts, and none for a country without clubs', async () => {
      for (const off of [{ on: false }, { 'game.shared-player.on': false }, { 'market.es.on': false }, { 'game.shared-player.cup': undefined }, { 'game.shared-player.cup': 'maybe' }]) {
        await switches({ ...ON, ...off });
        expect(await build(), JSON.stringify(off)).toEqual({});
      }
      expect(await homes()).toEqual([]);
    });

    it('two easy pairs of the country a day from tomorrow on, in the first three places; the other eight are the world\'s of that very day', async () => {
      const days = await world();
      expect(await build()).toEqual({ es: days.filter((d) => d.day > '2027-03-01').map((d) => d.day) });
      const made = await homes();
      expect(made).toHaveLength(4);
      for (const { day, content, version } of made) {
        const w = days.find((d) => d.day === day)!;
        expect(content.pairs).toHaveLength(2);
        expect(content.pairs.every((p) => p.at < 3 && isHome(p.pair) && p.pair.accepted.length >= 4)).toBe(true);
        const theirs = indexDay({ day, number: 1, contentVersion: Number(w.version), pairs: w.pairs })!;
        const { day: whole, open } = composePairs({ day, number: 1, contentVersion: Number(version), content }, theirs)!;
        expect(open).toBe(true);
        expect(whole.pairs.filter((_, i) => !whole.home.includes(i))).toEqual(w.pairs.pairs.filter((_, i) => !whole.home.includes(i)));
        const clubs = whole.pairs.flatMap((p) => [p.a.key, p.b.key]);
        expect(new Set(clubs).size).toBe(20);
        const best = whole.pairs.flatMap((p) => p.accepted.slice(0, 3));
        expect(new Set(best).size).toBe(best.length);
        expect(w.pairs.pairs.map(keyOf)).not.toContain(keyOf(content.pairs[0]!.pair));
      }
      const all = made.flatMap((m) => m.content.pairs.map((p) => keyOf(p.pair)));
      expect(new Set(all).size).toBe(all.length);
      expect(await build()).toEqual({});
      expect(await homes()).toEqual(made);
      // The world's later days ask none of them again.
      await switches({ ...ON, 'game.shared-player.on': false });
      await policy('days.shared-player.ahead', 9);
      await drawnDays.build('shared-player', 'test', NOW);
      const later = (await world()).filter((d) => d.day > '2027-03-05').flatMap((d) => d.pairs.pairs.map(keyOf));
      expect(later).toHaveLength(50);
      expect(later.filter((k) => all.includes(k))).toEqual([]);
    });

    it('a pair of the country the world has in an easy place already counts as one and stays', async () => {
      const days = (await world()).filter((d) => d.day > '2027-03-01');
      const some = days.filter((d) => d.pairs.pairs.some(isHome));
      expect(some.length).toBeGreaterThan(0);
      for (const d of some) { const theirs = d.pairs.pairs.find(isHome); await reorder(d, (a, b) => Number(b === theirs) - Number(a === theirs) || Number(isHome(a)) - Number(isHome(b))); }
      await build();
      for (const { day, content } of await homes()) {
        const already = some.some((d) => d.day === day);
        expect(content.pairs, day).toHaveLength(already ? 1 : 2);
        if (already) expect(content.pairs[0]!.at).not.toBe(0);
      }
    });

    it('follows a world\'s day that is changed before it opens; pairs that no longer go with it are made again', async () => {
      await build();
      const [a, b] = await homes();
      const day = async (on: string) => (await world()).find((d) => d.day === on)!;
      const change = async (on: string, edit: (pack: Pack) => void) => {
        const w = await day(on); edit(w.pairs);
        await sql`UPDATE shared_player_days SET pairs = ${sql.json(w.pairs as never)}, content_version = ${contentHash(w.pairs)} WHERE day = ${on}`;
      };
      const free = (h: HomePairs) => Array.from({ length: 10 }, (_, i) => i).find((i) => !h.pairs.some((p) => p.at === i))!;
      // One more right answer somewhere.
      await change(a!.day, (p) => { p.pairs[free(a!.content)]!.accepted.push(u.players[700]!.id); });
      // And a pair that has a club of the country's pair now.
      await change(b!.day, (p) => { p.pairs[free(b!.content)]!.a = b!.content.pairs[0]!.pair.a; });
      const served = async (h: (typeof a)) => { const w = await day(h!.day); return composePairs({ day: h!.day, number: 1, contentVersion: Number(h!.version), content: h!.content }, indexDay({ day: h!.day, number: 1, contentVersion: Number(w.version), pairs: w.pairs })!)?.open ?? false; };
      expect(await served(a)).toBe(false);
      expect(await build()).toEqual({ es: [b!.day] });
      const [a2, b2] = await homes();
      expect(a2!.content.pairs).toEqual(a!.content.pairs);
      expect(a2!.version).not.toBe(a!.version);
      expect(await served(a2)).toBe(true); expect(await served(b2)).toBe(true);
      expect(b2!.content.pairs.map((p) => keyOf(p.pair))).not.toEqual(b!.content.pairs.map((p) => keyOf(p.pair)));
    });

    it('the Day Judge reads them before they are stored, two a day, beside its reading of the world\'s days; switched off meanwhile, nothing comes of it', async () => {
      await policy('days.shared-player.judge', true); await policy('days.shared-player.ahead', 2);
      expect(await build()).toEqual({});
      const jobs = () => sql<Array<{ input: { reading: string; game: string; market: string; items: Array<{ id: string; text: string }> } }>>`SELECT input FROM harness.jobs WHERE kind = 'day_judge' AND status = 'queued'`;
      const [job] = await jobs();
      expect(job!.input).toMatchObject({ game: 'shared-player', market: 'es' });
      expect(job!.input.items.map((i) => i.id)).toEqual(['2027-03-02:0', '2027-03-02:1', '2027-03-03:0', '2027-03-03:1']);
      expect((await sql`SELECT game FROM harness.day_readings WHERE status = 'reading'`)[0]!.game).toBe(readingOf('es'));
      expect(await build()).toEqual({}); expect(await homes()).toEqual([]);
      const answer = async (weak: string[] = []) => { const [j] = await jobs(); await sql`UPDATE harness.day_readings SET answer = ${sql.json(j!.input.items.map((i) => ({ id: i.id, verdict: weak.includes(i.id) ? 'weak' : 'good', reasons: weak.includes(i.id) ? ['nobody known'] : [], right: 50, doubt: '', why: '' })) as never)} WHERE id = ${j!.input.reading}`; await sql`UPDATE harness.jobs SET status = 'done' WHERE input->>'reading' = ${j!.input.reading}`; };
      await answer(['2027-03-03:1']);
      expect(await build()).toEqual({ es: ['2027-03-02'] });
      // The day that was sent back is made again without the weak pair, and only the new one is read.
      await build();
      expect((await jobs())[0]!.input.items).toHaveLength(1);
      await switches({ ...ON, 'market.es.on': false });
      await answer();
      expect(await build()).toEqual({});
      expect(await sql`SELECT 1 FROM harness.day_readings WHERE status = 'reading'`).toHaveLength(0);
      await switches(ON);
      expect((await homes()).map((h) => h.day)).toEqual(['2027-03-02']);
    });

    /** A footballer shown in the first pair of the first day turns out never to have been at one of its clubs. Returns the days that show it. */
    const mistake = async (own: ReturnType<typeof postgres>) => {
      const pair = (await homes())[0]!.content.pairs[0]!.pair;
      const club = u.clubs.find((c) => [pair.a.key, pair.b.key].includes(c.key))!;
      const man = pair.accepted[0]!;
      const shows = (list: Awaited<ReturnType<typeof homes>>) => list.filter((h) => h.content.pairs.some(({ pair: p }) => [p.a.key, p.b.key].includes(club.key) && p.accepted.slice(0, p.examples).includes(man))).map((h) => h.day);
      await neverPlayedFor(own, man, club);
      return shows;
    };
    const facts = () => postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => undefined, connection: { session_replication_role: 'replica' } as never });
    const heal = async (own: ReturnType<typeof postgres>) => { await storeUniverse(own, u); await storeCareers(own, u, []); await own.end(); };

    it('the facts of today call a pair wrong: a coming day is made anew by itself, an opened one is taken out; the world\'s wrong days of that night count against the same limit', async () => {
      await build();
      // The same pairs on a day that has opened by the real clock.
      const today = releaseDay(new Date());
      await sql`INSERT INTO daily_country_days (game, market, day, number, content_version, content) VALUES ('shared-player', 'es', ${today}, 1, 77, ${sql.json((await homes())[0]!.content as never)})`;
      expect(await lookAtCountryDays(HELD_PAIRS)).toEqual({ days: 5, wrong: [] });
      // Half past five in the morning in Georgia, and every game was looked at this night.
      const night = new Date(`${new Date().toISOString().slice(0, 10)}T01:30:00Z`);
      const looked = () => policy('hurt.looks', Object.fromEntries(['shared-player', 'conexiones', 'buscaminas', 'dato-falso', 'football-race', 'pistas', 'darts501', 'tenable', 'minuto'].map((g) => [g, { at: night.toISOString(), days: 1 }])));
      const asked = async () => (await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM harness.hurt_days WHERE state = 'asked'`)[0]!.n;
      const own = facts();
      try {
        const shows = await mistake(own);
        const before = await homes();
        const wrong = shows(before);
        expect(wrong.length).toBeGreaterThanOrEqual(2);
        await sql`DELETE FROM harness.hurt_days`;
        for (const d of ['2027-03-07', '2027-03-08']) await sql`INSERT INTO harness.hurt_days (game, day, version, what) VALUES ('conexiones', ${d}, 1, '{zorq}')`;
        await policy('hurt.auto', true); await policy('days.conexiones.store', true);
        // Each alone is under the limit, together they are not: neither side is touched.
        await policy('hurt.most', wrong.length + 1); await looked();
        await hurtDays.runDue(night);
        expect(await homes()).toEqual(before); expect(await asked()).toBe(0);
        expect((await hurtDays.board(night)).stopped).toEqual({ days: wrong.length + 2, most: wrong.length + 1 });
        // Found, and the switch goes off before anything is written.
        const found = (await lookAtCountryDays(HELD_PAIRS))!;
        expect(found.wrong.map((w) => w.day).sort()).toEqual([...wrong].sort());
        for (const key of ['hurt.auto', 'days.shared-player.store']) { await policy(key, false); expect(await correctCountryDays(HELD_PAIRS, found)).toBe(0); await policy(key, true); }
        expect(await homes()).toEqual(before);
        // One more is allowed: now they are corrected, and the world's are asked for.
        await policy('hurt.most', wrong.length + 2); await looked();
        await hurtDays.runDue(night);
        expect(await asked()).toBeGreaterThan(0);
        expect((await homes()).map((h) => h.day)).toEqual(before.map((h) => h.day).filter((d) => d === today || !wrong.includes(d)));
        expect((await sql`SELECT day::text AS day FROM daily_country_days WHERE out_at IS NOT NULL`).map((r) => r.day)).toEqual([today]);
        expect(await build()).toEqual({ es: wrong.filter((d) => d !== today) });
        expect(shows((await homes()).filter((h) => h.day !== today))).toEqual([]);
      } finally {
        await sql`DELETE FROM harness.hurt_days`; await sql`DELETE FROM harness.policies WHERE key IN ('hurt.most', 'hurt.looks', 'days.conexiones.store')`; await policy('hurt.auto', false);
        await heal(own);
      }
    });

    it('the common count fails after the look: nothing is corrected, and the look is done again later the same night', async () => {
      await build();
      const first = new Date(`${new Date().toISOString().slice(0, 10)}T01:00:00Z`);
      const later = new Date(first.getTime() + 2.5 * 3_600_000);
      const own = facts();
      const real = HELD_PAIRS.wrongNow;
      try {
        const shows = await mistake(own);
        const before = await homes();
        await sql`DELETE FROM harness.hurt_days`; await policy('hurt.auto', true); await policy('hurt.most', 25);
        await policy('hurt.looks', Object.fromEntries(['shared-player', 'conexiones', 'buscaminas', 'dato-falso', 'football-race', 'pistas', 'darts501', 'tenable', 'minuto'].map((g) => [g, { at: first.toISOString(), days: 1 }])));
        // The table of the count is gone the moment the look is over.
        HELD_PAIRS.wrongNow = async (tx, rows) => { const held = await real(tx, rows); await sql`ALTER TABLE harness.hurt_days RENAME TO hurt_days_away`; return held; };
        await hurtDays.runDue(first).catch(() => undefined);
        HELD_PAIRS.wrongNow = real;
        await sql`ALTER TABLE harness.hurt_days_away RENAME TO hurt_days`;
        expect(await homes()).toEqual(before);
        await hurtDays.runDue(later);
        expect((await homes()).map((h) => h.day)).toEqual(before.map((h) => h.day).filter((d) => !shows(before).includes(d)));
      } finally {
        HELD_PAIRS.wrongNow = real;
        await sql`ALTER TABLE IF EXISTS harness.hurt_days_away RENAME TO hurt_days`;
        await sql`DELETE FROM harness.policies WHERE key IN ('hurt.most', 'hurt.looks')`; await policy('hurt.auto', false);
        await heal(own);
      }
    });

    it('a correction of two of the world\'s days and a batch that takes the same two out in the other order do not hold each other up', async () => {
      await build();
      const [a, b] = await homes();
      const own = postgres(process.env.DATABASE_URL!, { max: 3, onnotice: () => undefined });
      const batch = await own.reserve();
      const days = (await world()).filter((d) => [a!.day, b!.day].includes(d.day)).map((d) => {
        const content = { ...d.pairs, pairs: [...d.pairs.pairs].reverse() };
        return { day: d.day, number: Math.round((Date.parse(d.day) - Date.parse('2026-10-05')) / 86_400_000), contentVersion: contentHash(content), content: content as Record<string, unknown> };
      });
      try {
        await batch`BEGIN`;
        expect(await takeOutCountryDay(batch as never, { game: 'shared-player', market: 'es', day: b!.day }, 'zorq')).toBe('again');
        const correction = seedDays(own as never, { game: 'shared_player', days }, { dryRun: false, allowCorrection: true });
        void correction.catch(() => undefined);
        await vi.waitFor(async () => expect((await own`SELECT 1 FROM pg_locks l JOIN pg_stat_activity x USING (pid) WHERE NOT l.granted AND x.datname = current_database()`).length).toBeGreaterThan(0), { timeout: 5_000 });
        expect(await takeOutCountryDay(batch as never, { game: 'shared-player', market: 'es', day: a!.day }, 'zorq')).toBe('again');
        await batch`COMMIT`;
        expect(await correction).toMatchObject({ corrected: 2, unranked: 0 });
      } finally { batch.release(); await own.end(); }
    });

    it('a reading of the world\'s days that was begun before a country got its pairs is not stored as it is', async () => {
      const { seenNow } = await import('../../src/modules/harness/harness.days.judge.js');
      const { SHARED_PLAYER } = await import('../../src/modules/harness/harness.days.pairs.js');
      const seen = (maker: object) => seenNow(sql as never, maker as never);
      const plain = { table: SHARED_PLAYER.table, rooms: SHARED_PLAYER.rooms };
      // Without a country's day it is what it was before there were any, so a reading from before the release goes on.
      const before = await seen(SHARED_PLAYER);
      expect(before).toBe(await seen(plain));
      await build();
      expect(await seen(plain)).toBe(before);
      expect(await seen(SHARED_PLAYER)).not.toBe(before);
    });

    it('a pair somebody else was given since it was picked is not stored: for the world\'s days a country\'s, for a country\'s day a room\'s too', async () => {
      const { pairsGiven, SHARED_PLAYER } = await import('../../src/modules/harness/harness.days.pairs.js');
      await build();
      const [home] = await homes();
      const pair = home!.content.pairs[0]!.pair;
      const near = (await world()).find((d) => d.day === '2027-03-04')!;
      const row = (day: string) => ({ day, number: 1, contentVersion: 1, content: { ...near.pairs, pairs: [pair, ...near.pairs.pairs.slice(1)] } });
      expect([...(await SHARED_PLAYER.spoilt!(sql as never, [row('2027-03-04'), row('2027-09-04')] as never))]).toEqual(['2027-03-04']);
      const own = { day: '2027-09-04', content: { pairs: [pair] } }, pairsOf = (c: object) => (c as { pairs: [] }).pairs;
      expect((await pairsGiven(sql as never, [own], pairsOf, true)).size).toBe(0);
      await sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, enabled) VALUES ('shared_player', 'zorq-given', 'easy', 'zorq-given', ${sql.json(pair as never)}, true)`;
      try { expect((await pairsGiven(sql as never, [own], pairsOf, true)).size).toBe(1); } finally { await sql`DELETE FROM room_pool WHERE item_id = 'zorq-given'`; }
    });

    it('the same name refused in two countries\' pairs of one place is two answers to read', async () => {
      const { playerReports } = await import('../../src/modules/harness/harness.player-reports.js');
      await sql`INSERT INTO game_reports (game, place, context, round, kind, typed, subject, locale) VALUES ('shared-player', 'daily', '2027-03-02', 0, 'answer_right', 'Zorq Name', 'a|b', 'es'), ('shared-player', 'daily', '2027-03-02', 0, 'answer_right', 'zorq name', 'c|d', 'tr'), ('shared-player', 'daily', '2027-03-02', 0, 'answer_right', 'Zorq Name', 'a|b', 'es')`;
      try {
        const { answers } = await playerReports.answers(50);
        expect(answers.filter((a) => /zorq name/i.test(a.typed)).map((a) => [a.subject, a.ids.length]).sort()).toEqual([['a|b', 2], ['c|d', 1]]);
      } finally { await sql`DELETE FROM game_reports WHERE typed ILIKE 'zorq name'`; }
    });

    it('the seed command keeps a country\'s pair away from the world\'s days around it', async () => {
      await build();
      const [home] = await homes();
      const own = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => undefined });
      const later = (await world()).find((d) => d.day === '2027-03-04')!;
      // Without the clubs it would share with the rest of that day.
      const pack = (n: number) => ({ release: RELEASE, pairs: [home!.content.pairs[0]!.pair, ...Array.from({ length: 9 }, (_, i) => ({ ...later.pairs.pairs[i]!, id: `far-${n}-${i}`, a: { ...later.pairs.pairs[i]!.a, key: `far-${n}-${i}-a` }, b: { ...later.pairs.pairs[i]!.b, key: `far-${n}-${i}-b` } }))] });
      const seed = (day: string, n: number) => { const content = pack(n); return seedDays(own as never, { game: 'shared_player', days: [{ day, number: 300 + n, contentVersion: contentHash(content), content: content as Record<string, unknown> }] }, { dryRun: true, allowCorrection: false }); };
      try {
        expect(home!.day).toBe('2027-03-02');
        await expect(seed('2027-04-30', 1)).rejects.toThrow(/on a country's day less than 60 days away/);
        expect(await seed('2027-05-01', 2)).toMatchObject({ fresh: 1 });
      } finally { await own.end(); }
    });

    it('without the table of the countries\' days the world\'s seed and the world\'s maker work as before there were any; when it is there and cannot be read they write nothing', async () => {
      const own = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => undefined });
      const [d] = (await world()).slice(-1);
      const content = { ...d!.pairs, pairs: d!.pairs.pairs.map((p, i) => ({ ...p, id: `cold-${i}`, a: { ...p.a, key: `cold-${i}-a` }, b: { ...p.b, key: `cold-${i}-b` } })) };
      const seed = () => seedDays(own as never, { game: 'shared_player', days: [{ day: '2027-05-01', number: 300, contentVersion: contentHash(content), content: content as Record<string, unknown> }] }, { dryRun: true, allowCorrection: false });
      const make = () => sharedPlayerRows(sql, ['2027-03-06'], '2027-03-01', () => SEED);
      try {
        await sql`ALTER TABLE daily_country_days RENAME TO daily_country_days_away`;
        try {
          expect(await seed()).toMatchObject({ fresh: 1 });
          expect(await make()).toHaveLength(1);
        } finally { await sql`ALTER TABLE daily_country_days_away RENAME TO daily_country_days`; }
        await sql`ALTER TABLE daily_country_days RENAME COLUMN content TO content_away`;
        try {
          for (const ask of [seed, make]) await expect(ask()).rejects.toThrow(/days of the countries cannot be read.*nothing was written/);
        } finally { await sql`ALTER TABLE daily_country_days RENAME COLUMN content_away TO content`; }
      } finally { await own.end(); }
    });

    it('a day the judge let through that has begun by the time it is stored is not noted as stored', async () => {
      const today = releaseDay(new Date());
      const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
      await sql`DELETE FROM shared_player_days WHERE day IN ('2027-03-01', '2027-03-04', '2027-03-05')`;
      for (const [from, to] of [['2027-03-02', today], ['2027-03-03', tomorrow]] as const) await sql`UPDATE shared_player_days SET day = ${to} WHERE day = ${from}`;
      await policy('days.shared-player.judge', true);
      const evening = new Date(`${today}T02:59:30Z`);
      const fill = () => buildCountryPairs('test', evening, () => 11);
      expect(await fill()).toEqual({});
      const [job] = await sql<Array<{ input: { reading: string; items: Array<{ id: string }> } }>>`SELECT input FROM harness.jobs WHERE kind = 'day_judge' AND status = 'queued'`;
      expect(new Set(job!.input.items.map((i) => i.id.slice(0, 10)))).toEqual(new Set([today, tomorrow]));
      await sql`UPDATE harness.day_readings SET answer = ${sql.json(job!.input.items.map((i) => ({ id: i.id, verdict: 'good', reasons: [], right: 50, doubt: '', why: '' })) as never)} WHERE id = ${job!.input.reading}`;
      expect(await fill()).toEqual({ es: [tomorrow] });
      const [reading] = await sql`SELECT status, result->'stored' AS stored FROM harness.day_readings WHERE id = ${job!.input.reading}`;
      expect(reading).toEqual({ status: 'done', stored: [tomorrow] });
    });

    it('began the evening before and got its lock after midnight: the day that has begun by the database\'s clock gets no pairs any more', async () => {
      const today = releaseDay(new Date());
      const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
      await sql`DELETE FROM shared_player_days WHERE day IN ('2027-03-01', '2027-03-04', '2027-03-05')`;
      for (const [from, to] of [['2027-03-02', today], ['2027-03-03', tomorrow]] as const) await sql`UPDATE shared_player_days SET day = ${to} WHERE day = ${from}`;
      const evening = new Date(`${today}T02:59:30Z`);
      expect(releaseDay(evening) < today).toBe(true);
      const own = postgres(process.env.DATABASE_URL!, { max: 2, onnotice: () => undefined });
      const hold = await own.reserve();
      try {
        await hold`BEGIN`;
        await hold`SELECT pg_advisory_xact_lock(hashtext('wordgames-content'))`;
        const filling = buildCountryPairs('test', evening, () => 11);
        await vi.waitFor(async () => expect((await own`SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE NOT l.granted AND a.datname = current_database()`).length).toBeGreaterThan(0), { timeout: 5_000 });
        await hold`COMMIT`;
        expect(await filling).toEqual({ es: [tomorrow] });
        expect((await homes()).map((h) => h.day)).toEqual([tomorrow]);
      } finally { hold.release(); await own.end(); }
    });

    it('a pair whose best answers are not all in the older list of footballers the world\'s day was made from is not taken', async () => {
      const OLD = 'zorq-older';
      await build();
      const before = await homes();
      const gone = before[0]!.content.pairs[0]!.pair;
      await sql`INSERT INTO wordgame_releases (id, fingerprint, matcher_version, players) SELECT ${OLD}, ${OLD}, matcher_version, players FROM wordgame_releases WHERE id = ${RELEASE}`;
      await sql`INSERT INTO wordgame_players (release_id, pid, name, game_name, fame, aliases) SELECT ${OLD}, pid, name, game_name, fame, aliases FROM wordgame_players WHERE release_id = ${RELEASE} AND pid <> ${gone.accepted[0]!}`;
      try {
        const older = (await world()).find((d) => d.day === before[0]!.day)!.pairs;
        const pack_ = { release: OLD, pairs: older.pairs.map((p) => ({ ...p, release: OLD })) };
        await sql`UPDATE shared_player_days SET pairs = ${sql.json(pack_ as never)}, content_version = ${contentHash(pack_)} WHERE day = ${before[0]!.day}`;
        expect(await build()).toEqual({ es: [before[0]!.day] });
        const now = (await homes())[0]!.content;
        expect(now.release).toBe(OLD);
        expect(now.pairs).toHaveLength(2);
        for (const { pair: p } of now.pairs) expect(p.accepted).not.toContain(gone.accepted[0]!);
        expect(now.pairs.map((p) => keyOf(p.pair))).not.toContain(keyOf(gone));
      } finally {
        await sql`DELETE FROM shared_player_days`;
        await sql`DELETE FROM wordgame_players WHERE release_id = ${OLD}`; await sql`DELETE FROM wordgame_releases WHERE id = ${OLD}`;
      }
    });

    it('gives way to whoever is waiting while it looks for pairs', async () => {
      const club = (n: number) => ({ key: `zorq-${n}`, label: text(`Zorq ${n}`), crest: `club:zorq-${n}` });
      const options = Array.from({ length: 80 }, (_, i) => ({ key: clubPairKey(`zorq-${i * 2}`, `zorq-${i * 2 + 1}`), a: club(i * 2), b: club(i * 2 + 1), ease: 0.6 + (i % 7) / 100, best: [`p${i}-1`, `p${i}-2`, `p${i}-3`] })) as never;
      const world_ = Array.from({ length: 10 }, (_, i) => ({ a: `w${i}a`, b: `w${i}b`, stars: [`w${i}`], ease: 0.6 }));
      const shown = Array.from({ length: 1_200 }, (_, i) => ({ day: '2026-01-01', a: `s${i}a`, b: `s${i}b`, stars: [] }));
      const turn = vi.fn(async () => undefined);
      expect(await homePlaces('2027-03-02', world_, options, shown, 2, 1, new Set(), turn)).toHaveLength(2);
      expect(turn.mock.calls.length).toBeGreaterThan(200);
    });

    it('two servers at once make each day once', async () => {
      const got = await Promise.all([build(), build(), build()]);
      expect(got.flatMap((g) => g.es ?? []).sort()).toEqual(['2027-03-02', '2027-03-03', '2027-03-04', '2027-03-05']);
      expect(await homes()).toHaveLength(4);
    });
  });

  describe('playing them', () => {
    const TODAY = releaseDay(new Date());
    const day = (n: number) => new Date(Date.parse(`${TODAY}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
    // Each day its own clubs and its own answers, so that a word of the wrong day can be told anywhere.
    const club = (d: string, n: number, s: 'a' | 'b') => ({ key: `zorq-${d}-${n}-${s}`, label: text(`Zorq ${d} ${n}${s}`), crest: `club:zorq-${d}-${n}-${s}` });
    const men = (from: number) => u.players.slice(from, from + 3).map((p) => p.id);
    const pairOf = (d: string, n: number, from: number) => ({ id: `z-${d}-${n}`, release: RELEASE, a: club(d, n, 'a'), b: club(d, n, 'b'), accepted: men(from), examples: 3 });
    const pack = (d: string, from: number): Pack => ({ release: RELEASE, pairs: Array.from({ length: 10 }, (_, i) => pairOf(d, i, from + i * 3)) });
    const [today, before] = [pack('open', 100), pack('over', 200)];
    const homeOf = (d: string, from: number, version: number): HomePairs => ({ release: RELEASE, world: version, pairs: [{ at: 0, pair: pairOf(`${d}-home`, 0, from) }, { at: 2, pair: pairOf(`${d}-home`, 2, from + 3) }] });
    const nameOf = (id: string) => u.players.find((p) => p.id === id)!.name;
    const user = async (country: string | null) => { const id = randomUUID(); await sql`INSERT INTO users (id, nickname, country) VALUES (${id}, ${`Zorq ${id.slice(0, 6)}`}, ${country})`; return id; };
    const as = (id: string, country: string | null = null) => ({ 'x-test-user': id, ...(country && { 'x-test-country': country }) });
    const member = async (country: string) => as(await user(country), country);
    const guest = async (ip: string) => { const id = randomUUID(); await sql`INSERT INTO guest_sessions (id, token_hash) VALUES (${id}, ${id})`; return { 'x-guest-token': 'a'.repeat(64), 'x-test-guest': id, 'x-test-ip': ip }; };
    const start = (who: Record<string, string>, body: object = {}) => request(app).post('/p/start').set(who).send({ day: TODAY, locale: 'en', ...body });
    const move = (who: Record<string, string>, path: string, body: object) => request(app).post(`/p/${path}`).set(who).send(body);
    const get = (who: Record<string, string>, path: string, query: object = {}) => request(app).get(`/p/${path}`).set(who).query(query);
    const clubsOf = (body: { state: { clubs: Array<{ key: string }> | null } }) => body.state.clubs?.map((c) => c.key);
    /** Plays the ten pairs, `right` of them with a right answer. */
    async function playOut(who: Record<string, string>, content: Pack, right: number) {
      let { body } = await start(who);
      const seen: string[] = [];
      for (let i = 0; i < 10; i += 1) {
        ({ body } = await move(who, 'next', { runId: body.run.id, version: body.run.version }));
        seen.push(clubsOf(body)![0]!);
        if (i < right) ({ body } = await move(who, 'answer', { runId: body.run.id, version: body.run.version, answer: nameOf(content.pairs[i]!.accepted[0]!) }));
        else { await sql`UPDATE shared_player_runs SET state = jsonb_set(state, '{dl}', to_jsonb(round(extract(epoch FROM clock_timestamp()) * 1000) - 5000)) WHERE id = ${body.run.id}`; ({ body } = await start(who)); }
      }
      return { body, seen };
    }
    const spanish = (p: Pack, h: HomePairs): Pack => ({ ...p, pairs: p.pairs.map((x, i) => h.pairs.find((y) => y.at === i)?.pair ?? x) });
    const [home, homeBefore] = [homeOf('open', 300, 101), homeOf('over', 310, 100)];
    beforeAll(async () => {
      await empty();
      await sql`INSERT INTO shared_player_days (day, number, content_version, pairs) VALUES (${day(-1)}, 1, 100, ${sql.json(before as never)}), (${TODAY}, 2, 101, ${sql.json(today as never)})`;
      await sql`INSERT INTO daily_country_days (game, market, day, number, content_version, content) VALUES ('shared-player', 'es', ${day(-1)}, 1, 200, ${sql.json(homeBefore as never)}), ('shared-player', 'es', ${TODAY}, 2, 201, ${sql.json(home as never)})`;
      forget();
    });
    beforeEach(async () => { await sql`DELETE FROM shared_player_runs`; await switches(ON); });

    it('the country\'s pairs in their two places and the world\'s in the others; a right answer to each counts', async () => {
      const [ana, gia] = [await member('ES'), await member('GE')];
      const mine = await playOut(ana, spanish(today, home), 10);
      expect(mine.seen).toEqual(spanish(today, home).pairs.map((p) => p.a.key));
      expect(mine.body).toMatchObject({ country: 'es', state: { done: true, score: 10, ranked: true, rank: 1 } });
      const theirs = await playOut(gia, today, 3);
      expect(theirs.seen).toEqual(today.pairs.map((p) => p.a.key));
      expect(theirs.body).toMatchObject({ country: 'world', state: { done: true, score: 3, rank: 1 } });
      expect(await sql`SELECT market, score FROM shared_player_runs ORDER BY market`).toMatchObject([{ market: '', score: 3 }, { market: 'es', score: 10 }]);
      expect((await get(ana, 'leaderboard', { day: TODAY })).body).toMatchObject({ country: 'es', players: 1, small: true });
      expect((await request(app).get('/local/me').set(await member('ES'))).body).toMatchObject({ country: 'es', pairs: 2 });
    });

    it('no answer and no club of the open day reaches a player without an account, neither the country\'s nor the world\'s part', async () => {
      const secret = [...today.pairs, ...home.pairs.map((p) => p.pair)].flatMap((p) => [p.a.key, p.b.key, p.a.label.en, p.b.label.en, ...p.accepted.map(nameOf)]);
      const heard: string[] = [];
      for (const ip of [IP.ES, IP.GE]) {
        const who = await guest(ip);
        for (const country of [undefined, 'es', 'world', 'ge']) {
          const more = country ? { country } : {};
          const answers = [await start(who, more), await get(who, 'review', { day: TODAY, ...more }), await get({}, 'review', { day: TODAY, ...more }), await get(who, 'current', { day: TODAY, ...more }), await get({ 'x-test-ip': ip }, 'leaderboard', { day: TODAY, ...more }), await get(who, 'boards')];
          expect(answers.slice(0, 3).map((a) => a.status)).toEqual([403, 404, 404]);
          heard.push(...answers.map((a) => JSON.stringify(a.body)));
        }
        // What a guest does get: the day that is over, whole, with its answers at the end.
        let { body } = await start(who, { day: day(-1) });
        expect(body.country).toBe(ip === IP.ES ? 'es' : 'world');
        for (let i = 0; i < 10; i += 1) {
          ({ body } = await move(who, 'next', { runId: body.run.id, version: body.run.version }));
          heard.push(JSON.stringify(body));
          await sql`UPDATE shared_player_runs SET state = jsonb_set(state, '{dl}', to_jsonb(round(extract(epoch FROM clock_timestamp()) * 1000) - 5000)) WHERE id = ${body.run.id}`;
          ({ body } = await start(who, { day: day(-1) }));
          heard.push(JSON.stringify(body));
        }
        expect(body.state.done).toBe(true);
        for (const country of [undefined, 'es', 'world']) {
          const { status, body: review } = await get({}, 'review', { day: day(-1), ...(country && { country }) });
          expect(status).toBe(200);
          expect(review.pairs[0].clubs[0].key).toBe(country === 'es' ? homeBefore.pairs[0]!.pair.a.key : before.pairs[0]!.a.key);
          heard.push(JSON.stringify(review));
        }
        // A guest's run of the closed day opens no pair of the open one, whatever they send.
        const other = await start(await member('ES'));
        expect((await move(who, 'next', { runId: other.body.run.id, version: 0 })).status).toBe(403);
      }
      const all = heard.join('\n');
      expect(secret.filter((s) => all.includes(s))).toEqual([]);
      expect(all).toContain(nameOf(homeBefore.pairs[0]!.pair.accepted[0]!));
    });

    /** The world's day of today as its correction leaves it: another pair in place 4, by another list of footballers. */
    const corrected = (): Pack => ({ release: 'zorq-newer', pairs: today.pairs.map((p, i) => (i === 4 ? pairOf('fixed', 4, 400) : p)).map((p) => ({ ...p, release: 'zorq-newer' })) });
    const correct = (tx: typeof sql, pack_ = corrected()) => tx`UPDATE shared_player_days SET pairs = ${tx.json(pack_ as never)}, content_version = 999 WHERE day = ${TODAY}`;
    const uncorrect = async () => {
      await sql.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`UPDATE shared_player_days SET pairs = ${tx.json(today as never)}, content_version = 101, updated_at = clock_timestamp() WHERE day = ${TODAY}`;
        await tx`UPDATE daily_country_days SET content = content - 'beside', updated_at = clock_timestamp() WHERE day = ${TODAY}`;
      });
      forget();
    };
    beforeAll(async () => {
      await sql`INSERT INTO wordgame_releases (id, fingerprint, matcher_version, players) SELECT 'zorq-newer', 'zorq-newer', matcher_version, players FROM wordgame_releases WHERE id = ${RELEASE} ON CONFLICT DO NOTHING`;
      await sql`INSERT INTO wordgame_players (release_id, pid, name, game_name, fame, aliases) SELECT 'zorq-newer', pid, name, game_name, fame, aliases FROM wordgame_players WHERE release_id = ${RELEASE} ON CONFLICT DO NOTHING`;
    });

    it('the world\'s day and the country\'s were both made anew before the day opened, and this server knows one of them or neither: who starts gets the country\'s', async () => {
      // As it was written the evening before; an opened day is changed by nobody.
      const made = (pack_: Pack, version: number, own: HomePairs, ownVersion: number) => sql.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`UPDATE shared_player_days SET pairs = ${tx.json(pack_ as never)}, content_version = ${version}, updated_at = clock_timestamp() WHERE day = ${TODAY}`;
        await tx`UPDATE daily_country_days SET content = ${tx.json(own as never)}, content_version = ${ownVersion}, updated_at = clock_timestamp() WHERE day = ${TODAY}`;
      });
      const clock = Date.now.bind(Date);
      let ahead = 0;
      vi.spyOn(Date, 'now').mockImplementation(() => clock() + ahead);
      try {
        for (const known of ['the new country day, the old world\'s', 'neither']) {
          ahead = 0;
          await made(today, 101, home, 201);
          forget();
          expect((await start(await member('ES'))).body.country, 'before').toBe('es');
          // Its copy of the world's days is half as old as the one of the countries'.
          ahead = CONTENT_REFRESH_MS / 2;
          sharedPlayerDailyContent.invalidate(); await sharedPlayerDailyContent.get();
          await made({ ...today, pairs: today.pairs.map((p, i) => (i === 4 ? pairOf('fixed', 4, 400) : p)) }, 102, { ...home, world: 102 }, 202);
          if (known !== 'neither') ahead = CONTENT_REFRESH_MS + 1_000;
          const late = await start(await member('ES'));
          expect([late.status, late.body.country], known).toEqual([200, 'es']);
        }
      } finally {
        vi.mocked(Date.now).mockRestore();
        await made(today, 101, home, 201);
        forget();
      }
    });

    it('the world\'s day is corrected while a server still has the old one in memory: nobody starts the country\'s any more, and who has begun plays all ten pairs they began with', async () => {
      const ana = await member('ES');
      const mine = spanish(today, home);
      let { body } = await start(ana);
      const seen: string[] = [];
      const pair = async (i: number) => {
        ({ body } = await move(ana, 'next', { runId: body.run.id, version: body.run.version }));
        seen.push(clubsOf(body)![0]!);
        ({ body } = await move(ana, 'answer', { runId: body.run.id, version: body.run.version, answer: nameOf(mine.pairs[i]!.accepted[0]!) }));
      };
      try {
        await pair(0);
        await correct(sql);
        // The pairs they still have are no free ones for anybody, and a report about one of them is about that one.
        const { pairsNow } = await import('../../src/modules/harness/harness.days.pairs.js');
        const shown = (await pairsNow(sql as never, TODAY)).shown.filter((s) => s.home && s.day === TODAY).map((s) => `${s.a}|${s.b}`);
        expect(shown).toEqual(expect.arrayContaining(today.pairs.map((p) => `${p.a.key}|${p.b.key}`)));
        // Nothing here has read it again yet.
        const late = await start(await member('ES'));
        expect([late.status, late.body.country]).toEqual([200, 'world']);
        await pair(1); await pair(2);
        forget();
        for (let i = 3; i < 10; i += 1) await pair(i);
        expect(seen).toEqual(mine.pairs.map((p) => p.a.key));
        expect(body).toMatchObject({ country: 'es', state: { done: true, score: 10, ranked: true, rank: 1 } });
        const { homePairOf } = await import('../../src/modules/shared-player-daily/shared-player-daily.countries.js');
        const [run] = await sql<Array<{ user_id: string; version: string }>>`SELECT user_id, content_version::text AS version FROM shared_player_runs WHERE id = ${body.run.id}`;
        expect(await homePairOf({ kind: 'member', userId: run!.user_id }, TODAY, 4, run!.version)).toEqual({ market: 'es', own: false, clubs: [mine.pairs[4]!.a.key, mine.pairs[4]!.b.key].sort().join('|') });
        // The filler does not touch a day that has opened, and nobody else gets it.
        await policy('days.shared-player.store', true);
        await buildCountryPairs('test');
        expect((await start(await member('ES'))).body.country).toBe('world');
        const gia = await playOut(await member('GE'), corrected(), 10);
        expect([gia.seen[4], gia.body.state.score]).toEqual([corrected().pairs[4]!.a.key, 10]);
      } finally { await uncorrect(); }
    });

    it('corrected by the seed command itself: who has the country\'s day keeps its pairs, place and rewards; the world\'s runs of that day no longer count', async () => {
      const own = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => undefined, connection: { session_replication_role: 'replica' } as never });
      const folder = await mkdtemp(join(tmpdir(), 'zorq-days-'));
      // As the private builder writes it: every day since the first, one pack each. The two stored ones are in it, today's corrected.
      const START = '2026-10-06', all: string[] = [];
      for (let d = START; d <= TODAY; d = new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)) all.push(d);
      const command = async (todays: Pack, ...more: string[]) => {
        const days = all.map((d, i) => ({ day: d, number: i + 1, content: d === TODAY ? todays : d === day(-1) ? before : pack(`filler-${i}`, 400) }));
        await writeFile(join(folder, 'days.json'), JSON.stringify({ game: 'shared_player', days }));
        return promisify(execFile)('npx', ['tsx', 'scripts/wordgames-seed-days.ts', '--file', join(folder, 'days.json'), '--target', 'local', '--write', ...more], { env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL! } }).then((r) => r.stdout, (e: { stderr: string }) => { throw new Error(e.stderr); });
      };
      const mine = spanish(today, home);
      const { setRewardsEnabledForTests } = await import('../../src/modules/rewards/rewards.service.js');
      setRewardsEnabledForTests(true);
      try {
        // The stored days as that command would have stored them.
        for (const [d, p] of [[day(-1), before], [TODAY, today]] as const) {
          await own`UPDATE daily_country_days SET content = jsonb_set(content, '{world}', to_jsonb(${contentHash(p)}::bigint)) WHERE day = ${d}`;
          await own`UPDATE shared_player_days SET content_version = ${contentHash(p)}, number = ${all.indexOf(d) + 1} WHERE day = ${d}`;
        }
        forget();
        const [ana, bea] = [await member('ES'), await member('ES')];
        await playOut(ana, mine, 9);
        let { body } = await start(bea);
        for (let i = 0; i < 4; i += 1) { ({ body } = await move(bea, 'next', { runId: body.run.id, version: body.run.version })); ({ body } = await move(bea, 'answer', { runId: body.run.id, version: body.run.version, answer: nameOf(mine.pairs[i]!.accepted[0]!) })); }
        // Only runs of the country's day: to the command nobody has played the world's.
        expect(await command(corrected())).toMatch(/1 corrected/);
        forget();
        const gia = await member('GE');
        await playOut(gia, corrected(), 5);
        const again = { ...corrected(), pairs: corrected().pairs.map((p, i) => (i === 7 ? { ...pairOf('fixed', 7, 430), release: 'zorq-newer' } : p)) };
        await expect(command(again)).rejects.toThrow(/already have runs/);
        expect(await command(again, '--allow-correction')).toMatch(/1 corrected/);
        forget();
        for (let i = 4; i < 10; i += 1) { ({ body } = await move(bea, 'next', { runId: body.run.id, version: body.run.version })); ({ body } = await move(bea, 'answer', { runId: body.run.id, version: body.run.version, answer: nameOf(mine.pairs[i]!.accepted[0]!) })); }
        expect(body).toMatchObject({ country: 'es', state: { done: true, score: 10, ranked: true, rank: 1 } });
        expect((await get(ana, 'leaderboard', { day: TODAY })).body).toMatchObject({ country: 'es', players: 2, me: { rank: 2, score: 9 } });
        expect(await sql`SELECT market, ranked, count(*)::int AS n FROM shared_player_runs GROUP BY 1, 2 ORDER BY 1`).toEqual([{ market: '', ranked: false, n: 1 }, { market: 'es', ranked: true, n: 2 }]);
        // The finish counted for the rewards like any other.
        expect((await sql`SELECT count(DISTINCT user_id)::int AS n FROM reward_finishes WHERE game_key = 'shared_player' AND user_id = ANY(${[ana['x-test-user']!, bea['x-test-user']!]}::uuid[])`)[0]!.n).toBe(2);
      } finally {
        setRewardsEnabledForTests(null);
        await rm(folder, { recursive: true });
        await own`DELETE FROM shared_player_runs`;
        await own`DELETE FROM shared_player_days WHERE day < ${day(-1)}`;
        for (const [d, v, p] of [[day(-1), 100, before], [TODAY, 101, today]] as const) {
          await own`UPDATE shared_player_days SET content_version = ${v}, pairs = ${own.json(p as never)}, updated_at = clock_timestamp() WHERE day = ${d}`;
          await own`UPDATE daily_country_days SET content = jsonb_set(content - 'beside', '{world}', to_jsonb(${v}::int)), updated_at = clock_timestamp() WHERE day = ${d}`;
        }
        await own.end(); forget();
      }
    });

    it('the owner takes the word for the cup away while a start waits for the day: it gets the world\'s', async () => {
      const other = postgres(process.env.DATABASE_URL!, { max: 4, onnotice: () => undefined });
      const hold = await other.reserve();
      try {
        const ana = await member('ES');
        await start(ana);
        await hold`BEGIN`;
        await hold`SELECT 1 FROM shared_player_days WHERE day = ${TODAY} FOR UPDATE`;
        const late = Promise.resolve(start(await member('ES')));
        await vi.waitFor(async () => expect((await other`SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE NOT l.granted AND a.datname = current_database()`).length).toBeGreaterThan(0), { timeout: 5_000 });
        await other`DELETE FROM harness.policies WHERE key = 'local-content.game.shared-player.cup'`;
        await hold`COMMIT`;
        expect((await late).body).toMatchObject({ country: 'world' });
        // Who has begun goes on.
        expect((await start(ana)).body.country).toBe('es');
      } finally { hold.release(); await other.end(); await sql`DELETE FROM harness.policies WHERE key LIKE 'local-content.game.shared-player.cup.until'`; }
    });

    it('a start and a correction of the world\'s day at the same moment wait for each other', async () => {
      const other = postgres(process.env.DATABASE_URL!, { max: 4, onnotice: () => undefined });
      const waits = () => vi.waitFor(async () => expect((await other`SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND a.datname = current_database()`).length).toBeGreaterThan(0), { timeout: 5_000 });
      const hold = await other.reserve();
      try {
        // The correction is first: the start waits for it, and gets the world's day.
        const ana = await member('ES');
        await hold`BEGIN`;
        await correct(hold as unknown as typeof sql);
        const late = Promise.resolve(start(ana));
        await waits();
        await hold`COMMIT`;
        expect((await late).body).toMatchObject({ country: 'world' });
        await uncorrect();
        // The start is first: here a transaction that holds what a start holds. The correction waits, and what was begun keeps its pairs.
        const bea = await member('ES');
        await hold`BEGIN`;
        await hold`SELECT 1 FROM shared_player_days WHERE day = ${TODAY} FOR SHARE`;
        await hold`SELECT 1 FROM daily_country_days WHERE day = ${TODAY} FOR SHARE`;
        const begun = (await start(bea)).body;
        const fix = correct(other as unknown as typeof sql);
        void fix.execute();
        await waits();
        await hold`COMMIT`;
        await fix; forget();
        expect((await start(bea)).body).toMatchObject({ country: 'es', run: { id: begun.run.id }, state: { ranked: true } });
      } finally { hold.release(); await other.end(); await uncorrect(); }
    });

    it('the owner\'s word for the cup is read at the start itself: taken away or unreadable it is the world\'s day, whatever this server remembers', async () => {
      const ana = await member('ES');
      const mine = (await start(ana)).body;
      const cup = 'local-content.game.shared-player.cup';
      await sql`DELETE FROM harness.policies WHERE key = ${cup}`;
      expect(countryDailySwitches.known().games.has('shared-player')).toBe(true);
      expect((await start(await member('ES'))).body.country).toBe('world');
      expect((await start(ana)).body).toMatchObject({ country: 'es', run: { id: mine.run.id } });
      await switches(ON);
      await sql`ALTER TABLE harness.policies RENAME TO policies_away`;
      try { expect((await start(await member('ES'))).body.country).toBe('world'); } finally { await sql`ALTER TABLE harness.policies_away RENAME TO policies`; }
      expect((await start(await member('ES'))).body.country).toBe('es');
      await sql`DELETE FROM harness.policies WHERE key = ${`${cup}.until`}`;
    });

    it('a run somebody left is settled after the country was switched off and every server was started anew', async () => {
      const ana = await user('ES');
      let { body } = await start(as(ana, 'ES'));
      for (let i = 0; i < 10; i += 1) {
        ({ body } = await move(as(ana, 'ES'), 'next', { runId: body.run.id, version: body.run.version }));
        if (i < 9) ({ body } = await move(as(ana, 'ES'), 'answer', { runId: body.run.id, version: body.run.version, answer: nameOf(spanish(today, home).pairs[i]!.accepted[0]!) }));
      }
      await sql`UPDATE shared_player_runs SET state = jsonb_set(state, '{dl}', to_jsonb(round(extract(epoch FROM clock_timestamp()) * 1000) - 5000)) WHERE id = ${body.run.id}`;
      await switches({ on: false }); forget();
      // What a server knows from its own memory is not asked: a new one, that has seen no run, finds the country too.
      const { createCountryDaily } = await import('../../src/modules/daily/daily.countries.js');
      const anew = createCountryDaily({ game: 'shared-player', runs: 'shared_player_runs', label: 'Zorq', index: () => ({}), worldDays: async () => new Map(), compose: () => null, world: {}, service: () => ({}), refreshMs: 1_000 });
      expect(await anew.swept()).toEqual(['es']);
      await sweepSharedPlayerDaily();
      expect((await sql`SELECT done, score, market FROM shared_player_runs WHERE user_id = ${ana}`)[0]).toEqual({ done: true, score: 9, market: 'es' });
      expect(await anew.swept()).toEqual([]);
      // Its results page asks for the table of the run's country, and gets that one.
      expect((await get(as(ana, 'ES'), 'leaderboard', { day: TODAY, country: 'es' })).body).toMatchObject({ country: 'es', players: 1, me: { rank: 1 } });
      expect((await get(as(ana, 'ES'), 'review', { day: TODAY, country: 'ge' })).status).toBe(404);
    });

    it('a run nobody comes back to is settled by the clock on its own day', async () => {
      const ana = await member('ES');
      let { body } = await start(ana);
      ({ body } = await move(ana, 'next', { runId: body.run.id, version: body.run.version }));
      await sql`UPDATE shared_player_runs SET state = jsonb_set(state, '{dl}', to_jsonb(round(extract(epoch FROM clock_timestamp()) * 1000) - 5000)) WHERE id = ${body.run.id}`;
      expect(await sharedPlayerCountries.swept()).toEqual(['es']);
      expect(await sharedPlayerCountries.of('es').settleOverdue()).toBe(1);
      expect((await sql`SELECT state->>'open' AS open, jsonb_array_length(state->'res') AS n FROM shared_player_runs WHERE id = ${body.run.id}`)[0]).toEqual({ open: 'false', n: 1 });
    });

    it('with everything off no country\'s day is read, and every answer has the shape of before', async () => {
      await switches({ on: false }); forget();
      await sql`ALTER TABLE daily_country_days RENAME TO daily_country_days_away`;
      try {
        const { body } = await playOut(await member('ES'), today, 2);
        expect(body).not.toHaveProperty('country');
        expect((await get({}, 'leaderboard', { day: TODAY })).headers['cache-control']).toContain('public');
        expect((await request(app).get('/local/me').set(await member('ES'))).body).not.toHaveProperty('pairs');
      } finally { await sql`ALTER TABLE daily_country_days_away RENAME TO daily_country_days`; }
    });

    it('a report about a pair of the country is about its clubs, not about the world\'s pair in that place', async () => {
      const { homePairOf } = await import('../../src/modules/shared-player-daily/shared-player-daily.countries.js');
      const { refusedThere } = await import('../../src/modules/harness/harness.player-refusals.js');
      const id = await user('ES');
      await start(as(id, 'ES'));
      const player = { kind: 'member' as const, userId: id };
      const pairKey = (p: Pack['pairs'][number]) => [p.a.key, p.b.key].sort().join('|');
      const [{ version }] = await sql<[{ version: string }]>`SELECT content_version::text AS version FROM shared_player_runs WHERE user_id = ${id}`;
      expect(await homePairOf(player, TODAY, 0, version)).toEqual({ market: 'es', clubs: pairKey(home.pairs[0]!.pair), own: true });
      expect(await homePairOf(player, TODAY, 1, version)).toBeNull();
      // The day as it was before it was made anew is no word on what this player had; it is read once more, and if that does not help nobody knows.
      const older = vi.spyOn(sharedPlayerCountries, 'day').mockResolvedValueOnce({ ...(await sharedPlayerCountries.day('es', TODAY))!, contentVersion: 1, home: [] });
      try { expect(await homePairOf(player, TODAY, 0, version)).toMatchObject({ own: true }); } finally { older.mockRestore(); }
      expect(await homePairOf(player, TODAY, 0, '1')).toEqual({ market: 'es', clubs: null, own: false });
      // Its day cannot be read just now: still a report about the country's day, never about the world's pair in that place.
      const { resolveReported } = await import('../../src/modules/game-reports/game-reports.resolver.js');
      await move(as(id, 'ES'), 'next', { runId: (await start(as(id, 'ES'))).body.run.id, version: (await start(as(id, 'ES'))).body.run.version });
      const away = vi.spyOn(sharedPlayerCountries, 'day').mockResolvedValue(undefined);
      try { expect(await resolveReported({ game: 'shared-player', place: 'daily', context: TODAY, round: 0, kind: 'question_wrong' } as never, player)).toMatchObject({ item: { shelf: 'none', itemId: `daily:${TODAY}:es:0` }, subject: null }); } finally { away.mockRestore(); }
      const gap = async (key: string, typed: string) => {
        const [g] = await sql<Array<{ id: string }>>`INSERT INTO content_gaps (game, mode, board_key, context_fp, norm, verdict) VALUES ('shared_player', 'daily', ${key}, 'x', ${typed}, 'miss') RETURNING id`;
        await sql`INSERT INTO content_gap_days (gap_id, day, count) VALUES (${g!.id}, (now() AT TIME ZONE 'Asia/Tbilisi')::date, 1)`;
      };
      await gap(pairKey(home.pairs[0]!.pair), 'zorq home'); await gap(pairKey(today.pairs[0]!), 'zorq world'); await gap(pairKey(today.pairs[1]!), 'zorq second');
      const report = async (round: number) => (await sql<Array<{ id: string }>>`INSERT INTO game_reports (game, place, context, round, kind, comment, locale, user_id) VALUES ('shared-player', 'daily', ${TODAY}, ${round}, 'other', 'zorq', 'es', ${id}) RETURNING id`)[0]!.id;
      expect(await refusedThere(sql, await report(0))).toEqual(['zorq home']);
      expect(await refusedThere(sql, await report(1))).toEqual(['zorq second']);
    });

    it.each([false, true])('a complaint about one of the world\'s pairs of a country\'s day, and the world has another pair there since: a person gets it with the old clubs, no checker the new pair (words of players read: %s)', async (words) => {
      await policy('reports.words.on', words);
      const { gameReportsService } = await import('../../src/modules/game-reports/game-reports.service.js');
      const { playerReports } = await import('../../src/modules/harness/harness.player-reports.js');
      const { setSwitch } = await import('../../src/modules/harness/harness.maker-switches.js');
      const [id, plain] = [await user('ES'), await user('GE')];
      const night = new Date(`${new Date().toISOString().slice(0, 10)}T21:00:00Z`);
      const names = (p: Pack['pairs'][number]) => `${p.a.label.en} and ${p.b.label.en}`;
      setSwitch('report-reader', true);
      for (const t of ['harness.report_complaints', 'harness.report_items', 'game_reports']) await sql.unsafe(`DELETE FROM ${t}`);
      await sql`UPDATE harness.settings SET paused = false`;
      await sql`UPDATE harness.makers SET last_ok_at = NULL, finished_at = NULL WHERE id = 'report-reader'`;
      const file = (who: string, round = 1) => gameReportsService.file({ game: 'shared-player', place: 'daily', context: TODAY, round, kind: 'question_wrong', locale: 'en' } as never, { kind: 'member', userId: who }, 'web');
      const reach = async (who: string, land: string, content: Pack) => {
        let { body } = await start(as(who, land));
        ({ body } = await move(as(who, land), 'next', { runId: body.run.id, version: body.run.version }));
        ({ body } = await move(as(who, land), 'answer', { runId: body.run.id, version: body.run.version, answer: nameOf(content.pairs[0]!.accepted[0]!) }));
        await move(as(who, land), 'next', { runId: body.run.id, version: body.run.version });
      };
      try {
        await reach(id, 'ES', spanish(today, home));
        expect(await file(id)).toBe(true);
        expect(await sql`SELECT shelf, item_id FROM game_reports`).toMatchObject([{ shelf: 'days', item_id: `${TODAY}:1` }]);
        expect(await file(id, 0)).toBe(true);
        await correct(sql, { release: 'zorq-newer', pairs: today.pairs.map((p, i) => (i < 2 ? pairOf('fixed', i, 400) : p)).map((p) => ({ ...p, release: 'zorq-newer' })) });
        forget();
        await playerReports.runDue(night);
        expect(await sql`SELECT state, title, said FROM harness.report_items WHERE item_id = ${`${TODAY}:1`}`).toMatchObject([{ state: 'person', title: names(today.pairs[1]!), said: expect.stringContaining(`It was about ${names(today.pairs[1]!)}`) }]);
        // The country's own pair, reported too, goes the usual way although the world has another one in that place as well.
        const [round] = await sql<Array<{ asked: Array<{ id: string }> }>>`SELECT asked FROM harness.content_rounds WHERE game = 'player_reports' AND status = 'checking'`;
        expect(round!.asked.map((a) => a.id)).toEqual([`shared-player|days|${TODAY}:es:0`]);
        // "Bad" there would be about the new pair.
        expect((await playerReports.list({ page: 0 })).items.map((i) => [i.itemId, i.canMark])).toEqual([[`${TODAY}:1`, false], [`${TODAY}:es:0`, true]]);
      } finally {
        await uncorrect();
        await sql`DELETE FROM harness.jobs WHERE content_round_id IS NOT NULL`; await sql`DELETE FROM harness.content_rounds WHERE game = 'player_reports'`;
        for (const t of ['harness.report_complaints', 'harness.report_items', 'game_reports']) await sql.unsafe(`DELETE FROM ${t}`);
      }
      try {
        // Nothing was corrected, and a player of the world's day: the checkers read it as ever.
        await sql`UPDATE harness.makers SET last_ok_at = NULL, finished_at = NULL WHERE id = 'report-reader'`;
        await reach(plain, 'GE', today);
        expect([await file(id), await file(plain)]).toEqual([true, true]);
        await playerReports.runDue(night);
        expect(await sql`SELECT state, players FROM harness.report_items`).toMatchObject([{ state: 'asked', players: 2 }]);
      } finally {
        await sql`DELETE FROM harness.policies WHERE key = 'reports.words.on'`;
        await sql`DELETE FROM harness.jobs WHERE content_round_id IS NOT NULL`; await sql`DELETE FROM harness.content_rounds WHERE game = 'player_reports'`;
        setSwitch('report-reader', false);
        await sql`UPDATE harness.settings SET paused = true`;
        for (const t of ['harness.report_complaints', 'harness.report_items', 'game_reports']) await sql.unsafe(`DELETE FROM ${t}`);
      }
    });

    it.each([false, true])('a pair both checkers call wrong takes the country\'s day out by itself: who has begun plays on, who starts gets the world\'s (words of players read: %s)', async (words) => {
      await policy('reports.words.on', words);
      const { gameReportsService } = await import('../../src/modules/game-reports/game-reports.service.js');
      const { playerReports } = await import('../../src/modules/harness/harness.player-reports.js');
      const { setSwitch } = await import('../../src/modules/harness/harness.maker-switches.js');
      const id = await user('ES');
      const ana = as(id, 'ES');
      let { body } = await start(ana);
      ({ body } = await move(ana, 'next', { runId: body.run.id, version: body.run.version }));
      const night = new Date(`${new Date().toISOString().slice(0, 10)}T21:00:00Z`);
      setSwitch('report-reader', true);
      for (const t of ['harness.report_items', 'game_reports']) await sql.unsafe(`DELETE FROM ${t}`);
      await sql`UPDATE harness.settings SET paused = false`;
      await sql`UPDATE harness.makers SET last_ok_at = NULL, finished_at = NULL WHERE id = 'report-reader'`;
      try {
        expect(await gameReportsService.file({ game: 'shared-player', place: 'daily', context: TODAY, round: 0, kind: 'question_wrong', locale: 'en' } as never, { kind: 'member', userId: id }, 'web')).toBe(true);
        expect(await sql`SELECT shelf, item_id, content_version FROM game_reports`).toMatchObject([{ shelf: 'days', item_id: `${TODAY}:es:0`, content_version: '201' }]);
        await playerReports.runDue(night);
        const [round] = await sql<Array<{ id: string; asked: Array<{ id: string; order: number[] }> }>>`SELECT id, asked FROM harness.content_rounds WHERE game = 'player_reports' AND status = 'checking'`;
        const [job] = await sql<Array<{ input: { questions: Array<{ question: string }> } }>>`SELECT input FROM harness.jobs WHERE content_round_id = ${round!.id} LIMIT 1`;
        // They are asked about the country's pair, not about the world's in that place.
        expect(job!.input.questions[0]!.question).toContain(home.pairs[0]!.pair.a.label.en);
        expect(job!.input.questions[0]!.question).not.toContain(today.pairs[0]!.a.label.en);
        for (const [checker, model] of [['codex', 'gpt-6.3-astra'], ['claude', 'claude-opus-5-6']] as const) {
          const said = round!.asked.map((q) => ({ id: q.id, answer: 'AB'[q.order.indexOf(1)], verdict: 'ok', how: 'web', note: 'looked', url: 'https://www.vantaria-football.net/x', translations: [] }));
          await sql`INSERT INTO harness.content_round_answers (round_id, checker, model, items) VALUES (${round!.id}, ${checker}, ${model}, ${sql.json(said as never)})`;
        }
        await playerReports.runDue(night);
        expect(await sql`SELECT state FROM harness.report_items`).toMatchObject([{ state: 'out' }]);
        expect(await sql`SELECT 1 FROM daily_country_days WHERE day = ${TODAY} AND out_at IS NOT NULL`).toHaveLength(1);
        // No mark that somebody would have to deal with.
        expect(await sql`SELECT 1 FROM harness.content_marks WHERE item_id = ${`${TODAY}:es:0`}`).toHaveLength(0);
        expect((await start(await member('ES'))).body.country).toBe('world');
        ({ body } = await move(ana, 'answer', { runId: body.run.id, version: body.run.version, answer: nameOf(home.pairs[0]!.pair.accepted[0]!) }));
        expect([body.country, body.state.score]).toEqual(['es', 1]);
      } finally {
        await sql`DELETE FROM harness.policies WHERE key = 'reports.words.on'`;
        await sql`DELETE FROM harness.jobs WHERE content_round_id IS NOT NULL`; await sql`DELETE FROM harness.content_rounds WHERE game = 'player_reports'`;
        setSwitch('report-reader', false);
        await sql`UPDATE harness.settings SET paused = true`;
        await sql`UPDATE daily_country_days SET out_at = NULL WHERE day = ${TODAY}`; await sql`DELETE FROM harness.report_items`;
        forget();
      }
    });

    it('the word for the cup changed in a running season holds from the next one on; before a country\'s day has opened it changes at once', async () => {
      const cup = 'local-content.game.shared-player.cup';
      const until = async () => (await sql<Array<{ value: unknown }>>`SELECT value FROM harness.policies WHERE key = ${`${cup}.until`}`)[0]?.value;
      const said = (word: string | null) => (word ? policy(cup, word) : sql`DELETE FROM harness.policies WHERE key = ${cup}`);
      const reset = (n: number, ago: string) => sql`INSERT INTO ranked_reset_batches (season_number, started_at, completed_at) VALUES (${n}, now() - ${ago}::interval, now() - ${ago}::interval)`;
      const other = 'local-content.game.tenable.cup';
      try {
        // The last reset was a moment ago: today's country day is played in season 10.
        await reset(8, '1 minute'); await reset(9, '1 second');
        await policy(cup, 'counts');
        await policy(cup, 'apart'); await policy(cup, 'counts');
        // Season 10 is played under "counts": the first change says so, and no later one takes it back.
        expect(await until()).toEqual({ 10: 'counts' });
        await said(null); await said('apart');
        expect(await until()).toEqual({ 10: 'counts' });
        // Another game no country has had a day of.
        await policy(other, 'counts'); await policy(other, 'apart');
        expect(await sql`SELECT 1 FROM harness.policies WHERE key = ${`${other}.until`}`).toHaveLength(0);
        const ana = await user('ES');
        await playOut(as(ana, 'ES'), spanish(today, home), 7);
        const points = async (season: number) => {
          const read = await sql.begin((tx) => readSeason(tx, { season, from: new Date(Date.now() - 86_400_000), to: new Date(Date.now() + 86_400_000) }, randomUUID())) as Awaited<ReturnType<typeof readSeason>>;
          return read.scores.played_for_both!.find((x) => x.userId === ana)?.value ?? 0;
        };
        expect([await points(10), await points(11)]).toEqual([7, 0]);
      } finally {
        await sql`DELETE FROM harness.policies WHERE key LIKE ${`${other}%`} OR key = ${`${cup}.until`}`;
        await sql`DELETE FROM ranked_reset_batches WHERE season_number IN (8, 9)`;
        await sql`DELETE FROM harness.policies WHERE key = ${`${cup}.until`}`;
      }
    });

    it('the season cup adds a country\'s day only when the owner said "counts"', async () => {
      const [ana, gia] = [await user('ES'), await user('GE')];
      await playOut(as(ana, 'ES'), spanish(today, home), 7); await playOut(as(gia, 'GE'), today, 4);
      const cup = async (word: string | undefined) => {
        await switches({ 'game.shared-player.cup': word });
        const window = { season: 3, from: new Date(Date.now() - 86_400_000), to: new Date(Date.now() + 86_400_000) };
        const read = await sql.begin((tx) => readSeason(tx, window, randomUUID())) as Awaited<ReturnType<typeof readSeason>>;
        return new Map(read.scores.played_for_both!.map((s) => [s.userId, [s.value, s.days]]));
      };
      expect(await cup('counts')).toEqual(new Map([[ana, [7, 1]], [gia, [4, 1]]]));
      // The points stay out; the finished daily stays one (Daily Hero counts those).
      for (const word of ['apart', undefined, 'nonsense']) expect(await cup(word), String(word)).toEqual(new Map([[ana, [0, 1]], [gia, [4, 1]]]));
    });
  });

  it('the migration can be taken back while nobody has played, and run again', async () => {
    const own = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => undefined });
    const run = async (path: string) => { const text_ = await readFile(new URL(`../../supabase/${path}`, import.meta.url), 'utf8'); 
      if (!path.startsWith('rollbacks/')) { await own.begin((tx) => tx.unsafe(text_)); return; }
      // By hand, as in the release paper: a transaction of its own, and a second time it changes nothing.
      await own.unsafe(text_).catch(async (error) => { await own.unsafe('ROLLBACK'); throw error; });
      await own.unsafe(text_);
    };
    try {
      await own`UPDATE shared_player_runs SET market = 'es' WHERE id = (SELECT id FROM shared_player_runs LIMIT 1)`;
      for (const f of ['20270102100500_pairs_a_run_was_begun_with', '20270102100200_pairs_of_a_country']) await expect(run(`rollbacks/${f}_rollback.sql`)).rejects.toThrow(/keep this/);
      await own`DELETE FROM shared_player_runs`;
      for (const f of ['20270102100500_pairs_a_run_was_begun_with', '20270102100400_cup_word_of_a_season', '20270102100200_pairs_of_a_country']) await run(`rollbacks/${f}_rollback.sql`);
      await run('migrations/20270102100200_pairs_of_a_country.sql'); await run('migrations/20270102100300_pairs_of_a_country_validate.sql');
      await run('migrations/20270102100400_cup_word_of_a_season.sql'); await run('migrations/20270102100500_pairs_a_run_was_begun_with.sql');
      expect((await own`SELECT convalidated AS v FROM pg_constraint WHERE conname = 'chk_shared_player_runs_market'`)[0]!.v).toBe(true);
    } finally { await own.end(); }
  });
});
