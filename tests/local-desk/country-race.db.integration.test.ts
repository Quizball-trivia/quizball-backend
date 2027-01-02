import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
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

// Horserace with the player's own country on Saturdays: who makes it, when there is none, who gets it, and that a wrong one goes by itself.
// Real PostgreSQL with every migration. The names of countries are real, as the makers know them; every number is invented.

const url = process.env.COUNTRY_RACE_TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = throwaway(url);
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

const { sql, disconnectDb } = await import('../../src/db/index.js');
const { tournament, nations, stats } = await import('../hq/race.fixtures.js');
const { footballRaceRoutes } = await import('../../src/http/routes/football-race.routes.js');
const { localContentRoutes } = await import('../../src/http/routes/local-content.routes.js');
const { errorHandler } = await import('../../src/http/middleware/error-handler.js');
const { footballRaceCountries } = await import('../../src/modules/football-race/football-race.countries.js');
const { footballRaceContent } = await import('../../src/modules/football-race/football-race.service.js');
const { dayRaceSchema } = await import('../../src/modules/football-race/football-race.types.js');
const { compare, dealRace, raceTournamentDataSchema } = await import('../../src/modules/room/games/football-race/football-race.rules.js');
const { clearRaceTournamentCache } = await import('../../src/modules/room/games/football-race/football-race.releases.js');
const { countryDailySwitches } = await import('../../src/modules/daily/daily.countries.settings.js');
const { buildCountryRaces, forgetRaceRests, HELD_RACES, sameLevel, seeds, shareOf, teamsOf } = await import('../../src/modules/harness/harness.days.race.countries.js');
const { raceChecker } = await import('../../src/modules/harness/harness.days.readers.js');
const { loadDays, undoPlan } = await import('../../src/modules/harness/harness.days.remake.js');
const { deskCountry, DESK_MARKETS } = await import('../../src/modules/daily-challenges/local-questions.js');
const { foursomeKey, raceDay, raceRows, raceVersion } = await import('../../src/modules/harness/harness.days.race.js');
const { correctCountryDays, lookAtCountryDays } = await import('../../src/modules/harness/harness.days.out.js');
const { releaseDay } = await import('../../src/modules/daily/daily.calendar.js');
const { readSeason } = await import('../../src/modules/season-awards/season-awards.sources.js');

type DayRace = import('../../src/modules/football-race/football-race.types.js').DayRace;
const server = express().use(express.json()).use('/r', footballRaceRoutes).use('/local', localContentRoutes).use(errorHandler as never);
/** On an address of this Mac alone: another program can hold the same port on the others. */
let app: Server;
/** The invented tournament with some of its nations called like countries the makers know. */
const called = (id: string, names: readonly string[]) => {
  const as = new Map(nations.map((n, i) => [n.id, names[i] ?? n.id]));
  const keys = <T>(o: Record<string, T>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [as.get(k) ?? k, v]));
  return raceTournamentDataSchema.parse({ ...tournament(id), nations: nations.map((n) => ({ ...n, id: as.get(n.id)! })), stats: stats.map((s) => ({ ...s, values: keys(s.values), ...('details' in s && s.details ? { details: keys(s.details) } : {}) })) });
};
const WC = called('WC', ['Turkey', 'Brazil', 'Spain', 'Italy', 'Germany', 'France', 'Mexico']);
const COPA = called('COPA', ['Brazil', 'Argentina']);
/** Austria plays in it, and Germany does not. */
const EURO = called('EURO', ['Austria', 'Brazil', 'Spain', 'Italy', 'France', 'Belgium', 'Portugal']);
const policy = (key: string, value: unknown) => sql`INSERT INTO harness.policies (key, value) VALUES (${key}, ${sql.json(value as never)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
const switches = async (values: Record<string, unknown>) => {
  for (const [key, value] of Object.entries(values)) { if (value === undefined) await sql`DELETE FROM harness.policies WHERE key = ${`local-content.${key}`}`; else await policy(`local-content.${key}`, value); }
  countryDailySwitches.forget(); await countryDailySwitches.get();
};
const ON = { on: true, 'game.football-race.on': true, 'game.football-race.cup': 'counts', 'market.tr.on': true, 'market.ge.on': true };
const forget = () => { footballRaceContent.invalidate(); footballRaceCountries.refresh(); };

describe('how alike two races are', () => {
  it('the same tournament, and about the same share for the strongest', () => {
    expect([sameLevel('WC 0.3400', 'WC 0.3900'), sameLevel('WC 0.3400', 'WC 0.3901'), sameLevel('WC 0.3400', 'EURO 0.3400')]).toEqual([true, false, false]);
  });
});

describe('whose team has to race', () => {
  it('the country itself and not its neighbour, and any of the four of the United Kingdom', () => {
    for (const [market, teams] of [['de', ['Germany']], ['nl', ['Netherlands']], ['tr', ['Turkey']]] as const) expect(teamsOf(market), market).toEqual(teams);
    expect(DESK_MARKETS.filter((m) => teamsOf(m).length !== 1)).toEqual(['uk']);
  });
  it('only countries somebody can come from: whoever is from elsewhere has the world\'s race', () => {
    expect([...DESK_MARKETS].sort()).toEqual(['ar', 'br', 'de', 'es', 'fr', 'ge', 'it', 'nl', 'pt', 'tr', 'uk']);
    for (const code of ['AT', 'BE', 'GR', 'US', 'SE', 'MX', 'EG', 'IN', 'ID']) expect(deskCountry(code), code).toBeUndefined();
  });
});

describe.skipIf(!url)('Horserace with the player\'s own country once a week', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    expect((await sql`SELECT current_database() AS name`)[0]!.name).toBe(new URL(url!).pathname.slice(1));
    await sql`INSERT INTO football_race_releases (release, cutoff) VALUES (${WC.release}, '2026-01-01') ON CONFLICT DO NOTHING`;
    for (const t of [WC, COPA, EURO]) await sql`INSERT INTO football_race_tournaments (release, tournament, payload, checksum) VALUES (${t.release}, ${t.tournament.id}, ${sql.json(t as never)}, ${'a'.repeat(64)}) ON CONFLICT DO NOTHING`;
    app = await listenOnLoopback(server);
  }, 60_000);
  afterAll(async () => { await closeServer(app); await disconnectDb(); });
  const empty = async () => {
    await sql.begin(async (tx) => { await tx`SET LOCAL session_replication_role = replica`; for (const t of ['daily_country_days', 'football_race_runs', 'football_race_days']) await tx.unsafe(`DELETE FROM ${t}`); });
    forget(); forgetRaceRests();
  };

  describe('making them', () => {
    // A Monday.
    const NOW = new Date('2027-03-01T15:00:00Z');
    const SATURDAYS = ['2027-03-06', '2027-03-13', '2027-03-20', '2027-03-27'];
    const stored = () => sql<Array<{ market: string; day: string; content: DayRace }>>`SELECT market, day::text AS day, content FROM daily_country_days ORDER BY market, day`;
    const world = async () => new Map((await sql<Array<{ day: string; race: DayRace }>>`SELECT day::text AS day, race FROM football_race_days`).map((r) => [r.day, r.race]));
    const build = () => buildCountryRaces('test', NOW);
    beforeEach(async () => {
      await empty();
      const used = new Set<string>();
      for (const [i, day] of ['2027-03-05', '2027-03-06', '2027-03-07', '2027-03-13', '2027-03-20', '2027-03-27'].entries()) {
        // The third Saturday is of a tournament Turkey never plays in.
        const row = (await raceDay(day, [day === '2027-03-20' ? COPA : WC], used, 40 + i))!;
        used.add(foursomeKey(row.content.racers));
        await sql`INSERT INTO football_race_days (day, number, content_version, race) VALUES (${day}, ${row.number}, ${row.contentVersion}, ${sql.json(row.content as never)})`;
      }
      await policy('days.football-race.store', true); await policy('days.football-race.ahead', 30);
      let n = 0; vi.spyOn(seeds, 'next').mockImplementation(() => (n += 1));
      await switches(ON);
    });

    /** The seed command of the world with one race, as a person runs it. */
    const command = async (release: string, race: DayRace) => {
      const folder = await mkdtemp(join(tmpdir(), 'zorq-race-'));
      try {
        await writeFile(join(folder, 'days.json'), JSON.stringify({ release, days: [{ day: '2027-03-09', number: 2, race }] }));
        return await promisify(execFile)('npx', ['tsx', 'scripts/football-race-seed-days.ts', '--file', join(folder, 'days.json'), '--target', 'local', '--write'], { env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL! } }).then((r) => r.stdout, (e: { stderr: string }) => { throw new Error(e.stderr); });
      } finally { await rm(folder, { recursive: true }); }
    };

    it('without the table of the countries\' days the makers of the world\'s races work as before there were any; when it is there and cannot be read they write nothing', async () => {
      // A server that has just started and remembers nothing.
      await switches({ on: false });
      const make = () => raceRows(sql, ['2027-04-01'], () => 3);
      const spare = (await raceDay('2027-03-09', [EURO], new Set(), 21))!.content;
      await sql`ALTER TABLE daily_country_days RENAME TO daily_country_days_away`;
      try {
        expect(await make()).toHaveLength(1);
        expect(await command(EURO.release, spare)).toMatch(/Written: 1 day/);
      } finally { await sql`ALTER TABLE daily_country_days_away RENAME TO daily_country_days`; }
      await sql`DELETE FROM football_race_days WHERE day = '2027-03-09'`;
      await sql`ALTER TABLE daily_country_days RENAME COLUMN content TO content_away`;
      try {
        await expect(make()).rejects.toThrow(/days of the countries cannot be read.*nothing was written/);
        await expect(command(EURO.release, spare)).rejects.toThrow(/days of the countries cannot be read.*nothing was written/);
      } finally { await sql`ALTER TABLE daily_country_days RENAME COLUMN content_away TO content`; }
    });

    it('another server stored a country\'s first race a moment after this one had seen that there are none: the makers of the world\'s keep away from it all the same', async () => {
      await switches({ on: false });
      expect(await footballRaceCountries.everHad()).toBe(false);
      const make = async () => (await raceRows(sql, ['2027-04-01'], () => 3))[0]!.content;
      const first = await make();
      await sql`INSERT INTO daily_country_days (game, market, day, number, content_version, content) VALUES ('football-race', 'tr', '2027-03-13', 1, 5, ${sql.json(first as never)})`;
      // To the players' requests it still says so, for up to five minutes.
      expect(await footballRaceCountries.everHad()).toBe(false);
      expect(foursomeKey((await make()).racers)).not.toBe(foursomeKey(first.racers));
    });

    it('on Saturdays only, the country in it, of the tournament of the world\'s race and about as even; where there is no such race it is the world\'s', async () => {
      const got = await build();
      // Georgia is in neither tournament.
      expect(Object.keys(got)).toEqual(['tr']);
      const made = await stored();
      expect(made.length).toBeGreaterThanOrEqual(2);
      expect(made.map((d) => d.day)).toEqual(got.tr);
      const theirs = await world();
      for (const { day, content } of made) {
        expect(SATURDAYS.filter((d) => d !== '2027-03-20')).toContain(day);
        expect(dayRaceSchema.safeParse(content).success).toBe(true);
        expect(content.racers).toContain('Turkey');
        const beside = theirs.get(day)!;
        expect(content.data.tournament.id).toBe(beside.data.tournament.id);
        expect(Math.abs(shareOf(content) - shareOf(beside))).toBeLessThanOrEqual(0.0501);
      }
      const fours = [...made.map((d) => d.content), ...theirs.values()].map((r) => foursomeKey(r.racers));
      expect(new Set(fours).size).toBe(fours.length);
      forgetRaceRests();
      const before = JSON.stringify(made);
      await build();
      expect(JSON.stringify((await stored()).filter((d) => made.some((m) => m.day === d.day)))).toBe(before);
      // The world never races one of these fours again: the answers of a day that is over are public.
      const later = await raceRows(sql, ['2027-04-01', '2027-04-02', '2027-04-03'], () => 3);
      expect(later.filter((r) => made.some((m) => foursomeKey(m.content.racers) === foursomeKey(r.content.racers)))).toEqual([]);
    });

    it('nothing while a switch is off or the owner has not said how it counts', async () => {
      for (const off of [{ on: false }, { 'game.football-race.on': false }, { 'market.tr.on': false }, { 'game.football-race.cup': undefined }]) {
        await switches({ ...ON, ...off });
        expect(await build(), JSON.stringify(off)).toEqual({});
      }
      await switches(ON); await policy('days.football-race.store', false);
      expect(await build()).toEqual({});
      expect(await stored()).toEqual([]);
    });

    it('a market nobody can come from gets none, even switched on and with its team in the tournament', async () => {
      await switches({ ...ON, 'market.latam.on': true });
      expect(WC.nations.map((n) => n.id)).toContain('Mexico');
      expect(Object.keys(await build())).toEqual(['tr']);
      await switches({ 'market.latam.on': undefined });
    });

    it('Germany\'s race has Germany in it, or there is none: Austria alone is not enough', async () => {
      await switches({ ...ON, 'market.de.on': true });
      // Every Saturday's world race is of the tournament with Austria and without Germany, but the first.
      for (const [i, day] of SATURDAYS.slice(1).entries()) {
        const row = (await raceDay(day, [EURO], new Set(), 70 + i))!;
        await sql`UPDATE football_race_days SET race = ${sql.json(row.content as never)}, content_version = ${row.contentVersion} WHERE day = ${day}`;
      }
      await build();
      const german = (await stored()).filter((d) => d.market === 'de');
      expect(german.map((d) => d.day)).toEqual([SATURDAYS[0]]);
      expect(german[0]!.content.racers).toContain('Germany');
      await switches({ 'market.de.on': false });
    });

    it('whoever makes the world\'s races keeps away from a country\'s four: the repair of a bad day, a day put back in its place, the undo of a repair, and the seed command', async () => {
      // A release with one tournament of four nations: there is one race in it.
      const of = (four: readonly string[]) => {
        const pick = <T>(o: Record<string, T>) => Object.fromEntries(Object.entries(o).filter(([k]) => four.includes(k)));
        return raceTournamentDataSchema.parse({ ...WC, release: '2026-02-01-test', nations: WC.nations.filter((n) => four.includes(n.id)), stats: WC.stats.map((s) => ({ ...s, values: pick(s.values), ...(s.details ? { details: pick(s.details) } : {}) })) });
      };
      const others = WC.nations.map((n) => n.id).filter((id) => id !== 'Turkey');
      const fours = others.flatMap((a, i) => others.slice(i + 1).flatMap((b, j) => others.slice(i + j + 2).map((c) => ['Turkey', a, b, c])));
      // An even one: the repair takes no other.
      const four = fours.find((f) => dealRace(of(f), 4, 1)?.fair)!;
      const small = of(four);
      const only = (await raceDay('2027-03-06', [small], new Set(), 1))!;
      expect([...only.content.racers].sort()).toEqual([...four].sort());
      const theirs = () => sql`INSERT INTO daily_country_days (game, market, day, number, content_version, content) VALUES ('football-race', 'tr', '2027-03-13', 1, 5, ${sql.json(only.content as never)})`;
      await sql`DELETE FROM football_race_days WHERE day <> '2027-03-06'`;
      const bad = (await world()).get('2027-03-06')!;
      const [{ v }] = await sql<[{ v: string }]>`SELECT content_version::text AS v FROM football_race_days`;
      const plan = () => ({ id: randomUUID(), game: 'football-race' as const, madeAt: NOW.toISOString(), rooms: '', left: [], days: [{ day: '2027-03-06', state: 'good', before: { version: v, content: bad, number: 1 }, after: { ...only, day: '2027-03-06' } }] });
      try {
        await sql`INSERT INTO football_race_releases (release, cutoff, created_at) VALUES (${small.release}, '2026-01-01', now() + interval '1 day')`;
        await sql`INSERT INTO football_race_tournaments (release, tournament, payload, checksum) VALUES (${small.release}, 'WC', ${sql.json(small as never)}, ${'b'.repeat(64)})`;
        const again = async () => (await raceChecker(sql, ['2027-03-06'])).again('2027-03-06', bad, new Map());
        // While no country has raced them, they are free.
        expect(foursomeKey(((await again())!.content as DayRace).racers)).toBe(foursomeKey(four));
        await theirs();
        expect(await again()).toBeNull();
        expect(await loadDays(plan() as never, 1, NOW)).toEqual([{ day: '2027-03-06', done: false, why: expect.stringContaining('a country has raced these four') }]);
        expect((await world()).get('2027-03-06')).toEqual(bad);
        await expect(command(small.release, only.content)).rejects.toThrow(/four nations of a country's own race/);
        await sql`DELETE FROM daily_country_days`;
        expect(await command(small.release, only.content)).toMatch(/Written: 1 day/);
        expect([...(await world()).keys()]).toContain('2027-03-09');
        // The bad day is repaired, and then a country gets the four it had before.
        const repair = plan();
        repair.days[0]!.after = { ...(await raceDay('2027-03-06', [EURO], new Set(), 33))!, day: '2027-03-06' };
        expect(await loadDays(repair as never, 1, NOW)).toMatchObject([{ done: true }]);
        await sql`INSERT INTO daily_country_days (game, market, day, number, content_version, content) VALUES ('football-race', 'tr', '2027-03-13', 1, 5, ${sql.json(bad as never)})`;
        for (const write of [false, true]) expect(await undoPlan('football-race', repair.id, write, NOW)).toEqual([{ day: '2027-03-06', done: false, why: expect.stringContaining('a country has raced its old four since') }]);
        expect((await world()).get('2027-03-06')).toEqual(repair.days[0]!.after.content);
        await sql`DELETE FROM daily_country_days`;
        expect(await undoPlan('football-race', repair.id, true, NOW)).toMatchObject([{ done: true }]);
        expect((await world()).get('2027-03-06')).toEqual(bad);
      } finally {
        await sql`DELETE FROM football_race_days`; await sql`DELETE FROM football_race_tournaments WHERE release = ${small.release}`; await sql`DELETE FROM football_race_releases WHERE release = ${small.release}`;
      }
    });

    it('another race of the world that day: the country\'s is made anew or goes; numbers corrected since: the same', async () => {
      await build();
      const [first] = await stored();
      const row = (await raceDay(first!.day, [COPA], new Set(), 99))!;
      await sql`UPDATE football_race_days SET race = ${sql.json(row.content as never)}, content_version = ${row.contentVersion} WHERE day = ${first!.day}`;
      forgetRaceRests(); await build();
      expect((await stored()).map((d) => d.day)).not.toContain(first!.day);
      // A number of Turkey turns out to be another one.
      const [next] = await stored();
      const metricOf = new Map(next!.content.data.metrics.map((m) => [m.id, m]));
      const stat = next!.content.data.stats.find((s) => compare(s, metricOf.get(s.metric)!, next!.content.racers))!.id;
      const fixed = { ...WC, stats: WC.stats.map((s) => (s.id === stat ? { ...s, values: { ...s.values, Turkey: s.values.Turkey! + 500 } } : s)) };
      try {
        await sql`UPDATE football_race_tournaments SET payload = ${sql.json(fixed as never)} WHERE tournament = 'WC'`; clearRaceTournamentCache();
        await policy('hurt.auto', true);
        const found = (await lookAtCountryDays(HELD_RACES))!;
        expect(found.wrong.map((w) => w.day)).toContain(next!.day);
        expect(await correctCountryDays(HELD_RACES, found)).toBe(found.wrong.length);
        expect((await stored()).map((d) => d.day)).not.toContain(next!.day);
      } finally { await policy('hurt.auto', false); await sql`UPDATE football_race_tournaments SET payload = ${sql.json(WC as never)} WHERE tournament = 'WC'`; clearRaceTournamentCache(); }
    });
  });

  describe('playing them', () => {
    const TODAY = releaseDay(new Date());
    const day = (n: number) => new Date(Date.parse(`${TODAY}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
    let world: DayRace, worldBefore: DayRace, own: DayRace, ownBefore: DayRace;
    const user = async (country: string | null) => { const id = randomUUID(); await sql`INSERT INTO users (id, nickname, country) VALUES (${id}, ${`Zorq ${id.slice(0, 6)}`}, ${country})`; return id; };
    const as = (id: string, country: string | null = null) => ({ 'x-test-user': id, ...(country && { 'x-test-country': country }) });
    const member = async (country: string) => as(await user(country), country);
    const guest = async (ip: string) => { const id = randomUUID(); await sql`INSERT INTO guest_sessions (id, token_hash) VALUES (${id}, ${id})`; return { 'x-guest-token': 'a'.repeat(64), 'x-test-guest': id, 'x-test-ip': ip }; };
    const start = (who: Record<string, string>, body: object = {}) => request(app).post('/r/start').set(who).send({ day: TODAY, ...body });
    const move = (who: Record<string, string>, path: string, body: object) => request(app).post(`/r/${path}`).set(who).send(body);
    const get = (who: Record<string, string>, path: string, query: object = {}) => request(app).get(`/r/${path}`).set(who).query(query);
    /** Picks the stats the first nation leads alone: five of them win the race. */
    const winners = (race: DayRace) => { const metricOf = new Map(race.data.metrics.map((m) => [m.id, m])); return race.data.stats.filter((s) => { const c = compare(s, metricOf.get(s.metric)!, race.racers); return c?.leaders.length === 1 && c.leaders[0] === 0; }).map((s) => s.id); };
    async function playOut(who: Record<string, string>, race: DayRace) {
      let { body } = await start(who);
      for (const stat of winners(race).slice(0, 5)) ({ body } = await move(who, 'pick', { runId: body.run.id, version: body.run.version, stat }));
      return body;
    }
    beforeAll(async () => {
      await empty();
      const used = new Set<string>();
      const make = async (seed: number, home: string[] = []) => { for (let s = seed; ; s += 1) { const row = (await raceDay(TODAY, [WC], used, s, home))!; if (!row.plain && winners(row.content).length >= 5) { used.add(foursomeKey(row.content.racers)); return row.content; } } };
      [world, worldBefore, own, ownBefore] = [await make(1), await make(200), await make(400, ['Turkey']), await make(600, ['Turkey'])];
      await sql`INSERT INTO football_race_days (day, number, content_version, race) VALUES (${day(-1)}, 1, 100, ${sql.json(worldBefore as never)}), (${TODAY}, 2, 101, ${sql.json(world as never)})`;
      await sql`INSERT INTO daily_country_days (game, market, day, number, content_version, content) VALUES ('football-race', 'tr', ${day(-1)}, 1, 200, ${sql.json(ownBefore as never)}), ('football-race', 'tr', ${TODAY}, 2, 201, ${sql.json(own as never)})`;
    });
    beforeEach(async () => { await sql`DELETE FROM football_race_runs`; await sql`UPDATE daily_country_days SET out_at = NULL`; await switches(ON); forget(); });

    it('each their own race and table; the season cup counts the points as the owner said, and the finished day either way', async () => {
      const [ana, gia] = [await user('TR'), await user('GE')];
      const mine = await playOut(as(ana, 'TR'), own);
      expect(mine).toMatchObject({ country: 'tr', state: { done: true, result: 'won', score: 995, rank: 1 } });
      expect(mine.state.racers.map((r: { id: string }) => r.id)).toEqual(own.racers);
      expect(await playOut(as(gia, 'GE'), world)).toMatchObject({ country: 'world', state: { done: true, score: 995, rank: 1 } });
      expect((await get(as(ana, 'TR'), 'leaderboard', { day: TODAY })).body).toMatchObject({ country: 'tr', players: 1, small: true });
      expect((await request(app).get('/local/me').set(await member('TR'))).body).toMatchObject({ country: 'tr', days: ['football-race'] });
      const cup = async (word: string) => {
        await switches({ 'game.football-race.cup': word });
        const read = await sql.begin((tx) => readSeason(tx, { season: 3, from: new Date(Date.now() - 86_400_000), to: new Date(Date.now() + 86_400_000) }, randomUUID())) as Awaited<ReturnType<typeof readSeason>>;
        return new Map(read.scores.horserace!.map((s) => [s.userId, [s.value, s.days]]));
      };
      expect(await cup('counts')).toEqual(new Map([[ana, [995, 1]], [gia, [995, 1]]]));
      // In this database no season is running, so the word holds from now on.
      await sql`DELETE FROM harness.policies WHERE key = 'local-content.game.football-race.cup.until'`;
      expect(await cup('apart')).toEqual(new Map([[ana, [0, 1]], [gia, [995, 1]]]));
      await sql`DELETE FROM harness.policies WHERE key = 'local-content.game.football-race.cup.until'`;
    });

    it('without an account only the day that is over; the open race stays closed', async () => {
      const who = await guest('88.255.0.1');
      for (const country of [undefined, 'tr', 'world', 'ge']) {
        const more = country ? { country } : {};
        expect([(await start(who, more)).status, (await get(who, 'review', { day: TODAY, ...more })).status]).toEqual([403, 404]);
      }
      const { body } = await start(who, { day: day(-1) });
      expect([body.country, body.state.racers.map((r: { id: string }) => r.id)]).toEqual(['tr', ownBefore.racers]);
      expect((await get({}, 'review', { day: day(-1), country: 'tr' })).body.racers).toEqual(ownBefore.racers);
      expect((await get({}, 'review', { day: day(-1) })).body.racers).toEqual(worldBefore.racers);
    });

    it('taken out, switched off or the cup word taken away: who has begun races on to the same table, who starts gets the world\'s', async () => {
      const ana = await member('TR');
      let { body } = await start(ana);
      ({ body } = await move(ana, 'choose', { runId: body.run.id, version: body.run.version, nation: own.racers[0] }));
      await sql`UPDATE daily_country_days SET out_at = now() WHERE day = ${TODAY}`;
      expect((await start(await member('TR'))).body.country).toBe('world');
      await sql`UPDATE daily_country_days SET out_at = NULL WHERE day = ${TODAY}`; forget();
      await sql`DELETE FROM harness.policies WHERE key = 'local-content.game.football-race.cup'`;
      expect(countryDailySwitches.known().games.has('football-race')).toBe(true);
      expect((await start(await member('TR'))).body.country).toBe('world');
      await switches({ on: false }); forget();
      for (const stat of winners(own).slice(0, 5)) ({ body } = await move(ana, 'pick', { runId: body.run.id, version: body.run.version, stat }));
      expect(body).toMatchObject({ country: 'tr', state: { done: true, result: 'won' } });
      expect((await get(ana, 'leaderboard', { day: TODAY, country: 'tr' })).body).toMatchObject({ country: 'tr', me: { rank: 1 } });
    });

    it('the world\'s race of today is of another tournament by now: nobody new starts the country\'s, also where a server does not know it yet; who has begun races on', async () => {
      const ana = await member('TR');
      let { body } = await start(ana);
      await sql`UPDATE football_race_days SET race = ${sql.json((await raceDay(TODAY, [COPA], new Set(), 5))!.content as never)}, content_version = 102, updated_at = clock_timestamp() WHERE day = ${TODAY}`;
      try {
        // Nothing here has read it again yet.
        expect((await start(await member('TR'))).body.country).toBe('world');
        forget();
        expect((await start(await member('TR'))).body.country).toBe('world');
        ({ body } = await move(ana, 'pick', { runId: body.run.id, version: body.run.version, stat: winners(own)[0] }));
        expect(body).toMatchObject({ country: 'tr', state: { picks: 1, ranked: true } });
      } finally { await sql`UPDATE football_race_days SET race = ${sql.json(world as never)}, content_version = 101, updated_at = clock_timestamp() WHERE day = ${TODAY}`; forget(); }
    });

    it('the world\'s race is of the country\'s tournament only since a correction this server has not read: who starts gets the country\'s', async () => {
      const other = (await raceDay(TODAY, [COPA], new Set(), 5))!.content;
      const put = (race: DayRace, version: number) => sql`UPDATE football_race_days SET race = ${sql.json(race as never)}, content_version = ${version}, updated_at = clock_timestamp() WHERE day = ${TODAY}`;
      await put(other, 102); forget();
      try {
        expect((await start(await member('TR'))).body.country).toBe('world');
        await put(world, 103);
        expect((await start(await member('TR'))).body.country).toBe('tr');
      } finally { await put(world, 101); forget(); }
    });

    it('the world\'s race corrected by its seed command: only the world\'s runs lose their rank', async () => {
      const folder = await mkdtemp(join(tmpdir(), 'zorq-race-'));
      const [ana, gia] = [await member('TR'), await member('GE')];
      try {
        await playOut(ana, own); await playOut(gia, world);
        const fixed = (await raceDay(TODAY, [COPA], new Set(), 5))!.content;
        await writeFile(join(folder, 'days.json'), JSON.stringify({ release: WC.release, days: [{ day: TODAY, number: 2, race: fixed }] }));
        const { stdout } = await promisify(execFile)('npx', ['tsx', 'scripts/football-race-seed-days.ts', '--file', join(folder, 'days.json'), '--target', 'local', '--write', '--allow-correction'], { env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL! } });
        expect(stdout).toMatch(/1/);
        expect((await sql`SELECT content_version::text AS v FROM football_race_days WHERE day = ${TODAY}`)[0]!.v).toBe(String(raceVersion(dayRaceSchema.parse(fixed))));
        expect(await sql`SELECT market, ranked FROM football_race_runs ORDER BY market`).toEqual([{ market: '', ranked: false }, { market: 'tr', ranked: true }]);
      } finally {
        await rm(folder, { recursive: true });
        await sql`UPDATE football_race_days SET race = ${sql.json(world as never)}, content_version = 101, updated_at = clock_timestamp() WHERE day = ${TODAY}`; forget();
      }
    });
  });

  it('the migration can be taken back while nobody has played, and run again', async () => {
    const own = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => undefined });
    const run = async (path: string) => { const text = await readFile(new URL(`../../supabase/${path}`, import.meta.url), 'utf8'); 
      if (!path.startsWith('rollbacks/')) { await own.begin((tx) => tx.unsafe(text)); return; }
      // By hand, as in the release paper: a transaction of its own, and a second time it changes nothing.
      await own.unsafe(text).catch(async (error) => { await own.unsafe('ROLLBACK'); throw error; });
      await own.unsafe(text);
    };
    try {
      await own`UPDATE football_race_runs SET market = 'tr' WHERE id = (SELECT id FROM football_race_runs LIMIT 1)`;
      await expect(run('rollbacks/20270102100800_race_of_a_country_rollback.sql')).rejects.toThrow(/keep this column/);
      await own`DELETE FROM football_race_runs`;
      await run('rollbacks/20270102100800_race_of_a_country_rollback.sql');
      await run('migrations/20270102100800_race_of_a_country.sql'); await run('migrations/20270102100900_race_of_a_country_validate.sql');
      expect((await own`SELECT convalidated AS v FROM pg_constraint WHERE conname = 'chk_football_race_runs_market'`)[0]!.v).toBe(true);
    } finally { await own.end(); }
  });
});
