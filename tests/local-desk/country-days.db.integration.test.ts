import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import 'express-async-errors';
import express from 'express';
import postgres from 'postgres';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';
import { closeServer, listenOnLoopback } from '../http/loopback-server.js';
import { throwaway } from './desk-line.js';

// A country's own day of the daily Tic Tac Toe: who gets which board, that the run keeps it, who fills the days, and that online
// play leaves such a board alone. Real PostgreSQL with every migration; its days, boards and players are emptied. Invented boards.

const url = process.env.COUNTRY_DAYS_TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = throwaway(url);
vi.mock('../../src/http/middleware/auth.js', () => {
  const read = (req: { headers: Record<string, string>; user?: unknown }, _res: unknown, next: () => void) => {
    if (req.headers['x-test-user']) req.user = { id: req.headers['x-test-user'], role: req.headers['x-test-role'] ?? 'user', country: req.headers['x-test-country'] ?? null };
    next();
  };
  return { authMiddleware: read, optionalAuthMiddleware: read };
});
vi.mock('../../src/http/middleware/guest-http-budget.js', () => { const pass = (_q: unknown, _s: unknown, next: () => void) => next(); return { guestHttpBudget: () => pass, requireGuestHttpEnabled: pass }; });
vi.mock('../../src/modules/guest/guest.middleware.js', () => ({ guestAuthMiddleware: (req: { headers: Record<string, string>; guest?: unknown }, _res: unknown, next: () => void) => { req.guest = { id: req.headers['x-test-guest'] }; next(); } }));
vi.mock('../../src/http/client-ip.js', async (orig) => ({ ...(await orig<object>()), resolveTrustedClientIp: (req: { headers: Record<string, string> }) => req.headers['x-test-ip'] }));
const judge = vi.hoisted(() => ({ judge: vi.fn(), samples: vi.fn(async () => []), refusal: vi.fn(async () => null), diagnose: vi.fn(async () => null) }));
vi.mock('../../src/modules/football-grid/football-grid-solo.service.js', () => ({ footballGridSoloService: judge }));

const { sql, disconnectDb } = await import('../../src/db/index.js');
const { gridDailyRoutes } = await import('../../src/http/routes/grid-daily.routes.js');
const { localContentRoutes } = await import('../../src/http/routes/local-content.routes.js');
const { countryBoardsToWarm, gridDailyCountries } = await import('../../src/modules/grid-daily/index.js');
const { gridDailyContent } = await import('../../src/modules/grid-daily/grid-daily.service.js');
const { createCountryDaily } = await import('../../src/modules/daily/daily.countries.js');
const { countryDailySwitches } = await import('../../src/modules/daily/daily.countries.settings.js');
const { errorHandler } = await import('../../src/http/middleware/error-handler.js');
const { releaseDay } = await import('../../src/modules/grid-daily/grid-daily.days.js');
const { takeOutCountryDay } = await import('../../src/modules/harness/harness.days.out.js');
const { buildCountryGridDays } = await import('../../src/modules/harness/harness.days.grid.countries.js');
const { buildGridDays, daysOfBoards } = await import('../../src/modules/harness/harness.days.grid.js');
const { ticTacToeBoards } = await import('../../src/modules/harness/harness.ranked-runway.js');
const { footballGridRepo } = await import('../../src/modules/football-grid/football-grid.repo.js');

const db = { sql };
const server = express().use(express.json()).use('/g', gridDailyRoutes).use('/local', localContentRoutes).use(errorHandler as never);
/** On an address of this Mac alone: another program can hold the same port on the others. */
let app: Server;
const TODAY = releaseDay(new Date());
const day = (n: number) => new Date(Date.parse(`${TODAY}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const policy = (key: string, value: unknown) => db.sql`INSERT INTO harness.policies (key, value) VALUES (${key}, ${db.sql.json(value as never)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
const switches = async (values: Record<string, boolean>) => {
  for (const [key, value] of Object.entries(values)) await policy(`local-content.${key}`, value);
  countryDailySwitches.forget(); await countryDailySwitches.get();
};
const ON = { on: true, 'game.grid-daily.on': true, 'market.tr.on': true, 'market.uk.on': true, 'market.ge.on': true };
/** Addresses our own list places there. */
const IP = { TR: '88.255.0.1', GB: '81.2.69.142' } as const;

/** Published content cannot be changed; fixtures are written past those triggers. */
const write = (fn: (tx: typeof db.sql) => Promise<unknown>) => db.sql.begin(async (tx) => { await tx`SET LOCAL session_replication_role = replica`; await fn(tx as unknown as typeof db.sql); });
const RELEASE = randomUUID();
const LOCALES = ['en', 'es', 'ka', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'];
type Board = { id: string; checksum: string };
let made = 0;
/** An invented board; its place in the pool follows its number. */
async function board(over: { theme?: string; score?: number; familiarity?: number; /** What its clues are called; the others have names of their own. */ clues?: string[] } = {}): Promise<Board> {
  const n = made += 1;
  const ids = Array.from({ length: 6 }, () => randomUUID());
  for (const [i, id] of ids.entries()) await write((tx) => tx`INSERT INTO football_grid_criteria ${tx({ id, release_id: RELEASE, criterion_key: `club:zorq-${n * 10 + i}`, family: 'club', subtype: 'played', difficulty: 'easy', familiarity_score: 50, ...Object.fromEntries(LOCALES.map((l) => [`label_${l}`, over.clues?.[i] ?? `Zorqu ${n * 10 + i}`])) })}`);
  const id = randomUUID();
  const checksum = `zorq-board-${String(n).padStart(30, '0')}`;
  await write((tx) => tx`INSERT INTO football_grid_boards (id, release_id, version, row_criteria, column_criteria, difficulty, familiarity_score, canonical_checksum, approved_by, published_at, theme)
               VALUES (${id}, ${RELEASE}, 1, ${ids.slice(0, 3)}::uuid[], ${ids.slice(3)}::uuid[], 'easy', ${over.familiarity ?? 50}, ${checksum}, 'test', now(), ${over.theme ?? 'turkey'})`);
  await db.sql`INSERT INTO football_grid_board_difficulty (board_id, answers, correct, predicted_rate, score, weakest_cell_index, weakest_cell_rate, basis, suggested, verdict, cells)
               VALUES (${id}, 10, 8, 0.8, ${over.score ?? 0.8}, 0, 0.5, 'predicted', 'easy', 'keep', '[]')`;
  return { id, checksum };
}
async function user(country: string | null): Promise<string> {
  const id = randomUUID();
  await db.sql`INSERT INTO users (id, nickname, country) VALUES (${id}, ${`Zorq ${id.slice(0, 6)}`}, ${country})`;
  return id;
}
const as = (id: string, country: string | null = null, ip?: string) => ({ 'x-test-user': id, ...(country && { 'x-test-country': country }), ...(ip && { 'x-test-ip': ip }) });
const member = async (country: string) => as(await user(country), country);
const guest = async (ip: string) => {
  const id = randomUUID();
  await db.sql`INSERT INTO guest_sessions (id, token_hash) VALUES (${id}, ${id})`;
  return { 'x-guest-token': 'a'.repeat(64), 'x-test-guest': id, 'x-test-ip': ip };
};
const start = (who: Record<string, string>, body: object = {}) => request(app).post('/g/start').set(who).send({ day: TODAY, ...body });
const move = (who: Record<string, string>, path: string, body: object) => request(app).post(`/g/${path}`).set(who).send(body);
const table = (who: Record<string, string>, query: object = {}) => request(app).get('/g/leaderboard').set(who).query({ day: TODAY, ...query });
const home = async (who: Record<string, string>) => (await request(app).get('/local/me').set(who)).body as { country: string | null; games: Record<string, number>; days?: string[] };
/** Kick-off, `right` right answers, the end. */
async function playOut(who: Record<string, string>, right: number) {
  let { body } = await start(who);
  ({ body } = await move(who, 'kickoff', { runId: body.run.id, version: body.run.version }));
  for (let i = 0; i < right; i += 1) {
    judge.judge.mockResolvedValueOnce({ outcome: 'correct', player: { playerId: randomUUID(), name: `Zorq ${i}`, nameKa: null, imageUrl: null } });
    ({ body } = await move(who, 'guess', { day: TODAY, runId: body.run.id, version: body.run.version, cellIndex: i, text: `zorq ${i}` }));
  }
  ({ body } = await move(who, 'finish', { runId: body.run.id, version: body.run.version }));
  return body;
}
const storeWorld = (on: string, b: Board, version: number) => db.sql`INSERT INTO grid_daily_days (day, number, content_version, board) VALUES (${on}, ${version}, ${version}, ${db.sql.json({ boardId: b.id, checksum: b.checksum })})`;
const storeCountry = (market: string, on: string, b: Board, version: number, more: object = {}) => db.sql`
  INSERT INTO daily_country_days (game, market, day, number, content_version, content) VALUES ('grid-daily', ${market}, ${on}, 1, ${version}, ${db.sql.json({ boardId: b.id, checksum: b.checksum, ...more })})`;
const playing = (b: Board) => write((tx) => tx`INSERT INTO football_grid_matches (match_id, pairing_token, board_id, content_release_id, alias_release_id, resolver_policy_version, board_checksum, status, phase, origin, opener_user_id)
  VALUES (${randomUUID()}, ${randomUUID()}, ${b.id}, ${RELEASE}, ${RELEASE}, 1, ${b.checksum}, 'active', 'turn', 'random', ${randomUUID()})`);
const forget = () => { gridDailyContent.invalidate(); gridDailyCountries.refresh(); };
const empty = async () => {
  await write(async (tx) => {
    await tx`TRUNCATE daily_country_days, grid_daily_runs, grid_daily_days, football_grid_matches, football_grid_board_exposures, football_grid_board_certifications, football_grid_judge_versions, football_grid_board_difficulty, football_grid_boards, football_grid_criteria, football_grid_content_releases CASCADE`;
    await tx`INSERT INTO football_grid_content_releases (id, version, status, alias_version, resolver_policy_version, manifest_checksum, approved_by, approved_at, published_at) VALUES (${RELEASE}, 1, 'published', '1', '1', ${'c'.repeat(64)}, 'test', now(), now())`;
  });
  forget();
};

describe.skipIf(!url)('the daily Tic Tac Toe with days of its own for a country', () => {
  beforeAll(async () => { app = await listenOnLoopback(server); });
  afterAll(async () => { await closeServer(app); await disconnectDb(); });

  describe('who gets which board', () => {
    const boards: Record<'world' | 'tr' | 'uk' | 'worldBefore' | 'trBefore' | 'later' | 'held', Board> = {} as never;
    beforeAll(async () => {
      await empty();
      for (const name of ['world', 'tr', 'uk', 'worldBefore', 'trBefore', 'later', 'held'] as const) boards[name] = await board();
      await storeWorld(day(-1), boards.worldBefore, 100); await storeWorld(TODAY, boards.world, 101);
      await storeCountry('tr', TODAY, boards.tr, 201); await storeCountry('tr', day(-1), boards.trBefore, 202);
      await storeCountry('uk', TODAY, boards.uk, 203); await storeCountry('tr', day(5), boards.later, 204);
      await storeCountry('ge', TODAY, boards.held, 205, { reserved: randomUUID() });
      forget();
    }, 60_000);
    beforeEach(async () => {
      await db.sql`DELETE FROM grid_daily_runs`; await db.sql`DELETE FROM football_grid_board_exposures`;
      await switches(ON);
      judge.judge.mockReset();
    });
    afterEach(async () => { await db.sql`UPDATE daily_country_days SET out_at = NULL WHERE out_at IS NOT NULL`; gridDailyCountries.refresh(); });

    it('the country\'s own, and the world\'s where the country has none or one that is only reserved', async () => {
      for (const [country, name] of [['TR', 'tr'], ['GB', 'uk'], ['GE', 'world'], ['FR', 'world']]) {
        const { status, body } = await start(await member(country!));
        expect([country, status, body.country]).toEqual([country, 200, name]);
        expect((await db.sql`SELECT market FROM grid_daily_runs WHERE id = ${body.run.id}`)[0]!.market).toBe(name === 'world' ? '' : name);
      }
      expect(new Set(await countryBoardsToWarm())).toEqual(new Set([boards.tr.id, boards.uk.id, boards.trBefore.id]));
    });

    it.each(['on', 'game.grid-daily.on', 'market.tr.on'])('everybody the world\'s while %s is off', async (key) => {
      await switches({ [key]: false });
      const { status, body } = await start(await member('TR'));
      expect([status, (await db.sql`SELECT market FROM grid_daily_runs WHERE id = ${body.run.id}`)[0]!.market]).toEqual([200, '']);
      expect(await home(await member('TR'))).not.toHaveProperty('days');
    });

    it('with everything off no country\'s day is read or waited for, and every answer has the shape of before', async () => {
      const [before, who] = [await member('TR'), await member('TR')];
      const turkish = (await start(before)).body;
      await switches({ on: false }); forget();
      // Whoever reads the table now fails.
      await db.sql`ALTER TABLE daily_country_days RENAME TO daily_country_days_away`;
      try {
        const done = await playOut(who, 2);
        expect(done).not.toHaveProperty('country');
        for (const answer of [await start(who), await request(app).get('/g/current').set(who).query({ day: TODAY }), await table(who)]) {
          expect(answer.status).toBe(200);
          expect(answer.body).not.toHaveProperty('country'); expect(answer.body).not.toHaveProperty('small');
        }
        expect((await table({ 'x-test-ip': IP.TR })).headers['cache-control']).toContain('public');
        expect(await home(who)).not.toHaveProperty('days');
      } finally { await db.sql`ALTER TABLE daily_country_days_away RENAME TO daily_country_days`; }
      // A run of a country's day from before goes on, asked for in every way there is.
      forget();
      const again = await start(before);
      expect([again.body.run.id, again.body.country]).toEqual([turkish.run.id, 'tr']);
      expect((await request(app).get('/g/current').set(before).query({ day: TODAY })).body.country).toBe('tr');
      const { body } = await move(before, 'kickoff', { runId: turkish.run.id, version: turkish.run.version });
      expect(body.country).toBe('tr');
      expect((await move(before, 'finish', { runId: body.run.id, version: body.run.version })).body).toMatchObject({ country: 'tr', state: { done: true, rank: 1 } });
      // The page asks for the table of its run: that is the country's, not the world's the first player is in.
      const after = await table(before, { country: 'tr' });
      expect(after.body).toMatchObject({ country: 'tr', players: 1, me: { rank: 1 } });
      // An older page names no country: it is still the table of the run.
      expect((await table(before)).body).toMatchObject({ country: 'tr', players: 1, me: { rank: 1 } });
      expect((await table(who)).body).not.toHaveProperty('country');
    });

    it('a report whose board cannot be read is dropped, and the request answered as always', async () => {
      const id = await user('TR');
      await start(as(id, 'TR'));
      await db.sql`ALTER TABLE grid_daily_runs RENAME TO grid_daily_runs_away`;
      const { gridDailyService } = await import('../../src/modules/grid-daily/grid-daily.countries.js');
      try { await expect(gridDailyService.report({ kind: 'member', userId: id }, { day: TODAY, cellIndex: 0, text: 'Zorq' } as never)).resolves.toBeUndefined(); }
      finally { await db.sql`ALTER TABLE grid_daily_runs_away RENAME TO grid_daily_runs`; }
    });

    it('a member by the profile, wherever they are; one without a country in it the world\'s', async () => {
      expect((await start(as(await user('TR'), 'TR', IP.GB))).body.country).toBe('tr');
      expect((await start(as(await user(null), null, IP.TR))).body.country).toBe('world');
    });

    it('judges every guess on the board of the run, also after the switch was turned off', async () => {
      const who = await member('TR');
      let { body } = await start(who);
      await switches({ on: false });
      ({ body } = await move(who, 'kickoff', { runId: body.run.id, version: body.run.version }));
      judge.judge.mockResolvedValueOnce({ outcome: 'wrong' });
      const guess = await move(who, 'guess', { day: TODAY, runId: body.run.id, version: body.run.version, cellIndex: 0, text: 'zorq' });
      expect([guess.status, guess.body.country]).toEqual([200, 'tr']);
      expect(judge.judge).toHaveBeenCalledWith(expect.objectContaining({ boardId: boards.tr.id }));
      expect((await request(app).get('/g/current').set(who).query({ day: TODAY })).body.country).toBe('tr');
    });

    it('one run a day when the player moves to another country, opens a link or asks twice at once', async () => {
      const id = await user('TR');
      const first = await start(as(id, 'TR'));
      for (const body of [{}, { country: 'uk' }, { country: 'world' }]) {
        const again = await start(as(id, 'GB'), body);
        expect([again.body.run.id, again.body.country]).toEqual([first.body.run.id, 'tr']);
      }
      const other = await user('TR');
      const both = await Promise.all([start(as(other, 'TR')), start(as(other, 'TR'), { country: 'uk' }), start(as(other, 'TR'), { country: 'world' })]);
      expect(both.map((r) => r.status)).toEqual([200, 200, 200]);
      expect(new Set(both.map((r) => `${r.body.run.id} ${r.body.country}`)).size).toBe(1);
      expect(await db.sql`SELECT id FROM grid_daily_runs WHERE user_id = ${other}`).toHaveLength(1);
    });

    it('the board a shared link names; one that does not exist is as none', async () => {
      expect((await start(await member('GE'), { country: 'tr' })).body.country).toBe('tr');
      expect((await start(await member('TR'), { country: 'world' })).body.country).toBe('world');
      expect((await start(await member('TR'), { country: 'ge' })).body.country).toBe('tr');
      expect((await start(await member('TR'), { country: 'DROP TABLE' })).body.country).toBe('tr');
    });

    it('a complaint about a country\'s board is none about the world\'s square of that day', async () => {
      const { resolveReported } = await import('../../src/modules/game-reports/game-reports.resolver.js');
      const id = await user('TR');
      const run = (await start(as(id, 'TR'))).body.run;
      await move(as(id, 'TR'), 'kickoff', { runId: run.id, version: run.version });
      const told = await resolveReported({ game: 'grid-daily', place: 'daily', context: TODAY, round: 0, kind: 'question_wrong' } as never, { kind: 'member', userId: id });
      expect(told).toMatchObject({ item: { shelf: 'none', itemId: `daily:${TODAY}:tr:0` }, subject: expect.stringMatching(/^[^|]+\|[^|]+$/) });
    });

    it('the world\'s for a member who met the country\'s online', async () => {
      const id = await user('TR');
      await write((tx) => tx`INSERT INTO football_grid_board_exposures (user_id, board_id, match_id) VALUES (${id}, ${boards.tr.id}, ${randomUUID()})`);
      expect((await start(as(id, 'TR'))).body.country).toBe('world');
      expect(await home(as(id, 'TR'))).not.toHaveProperty('days');
    });

    it('starts nobody on a day that was taken out, from the very moment, and lets the started ones play on', async () => {
      const who = await member('TR');
      const { body } = await start(who);
      // This server has read the days a moment ago and does not know it yet.
      await db.sql`UPDATE daily_country_days SET out_at = now() WHERE market = 'tr' AND day = ${TODAY}`;
      expect((await start(await member('TR'))).body.country).toBe('world');
      expect((await start(who)).body).toMatchObject({ country: 'tr', run: { id: body.run.id } });
      const kick = await move(who, 'kickoff', { runId: body.run.id, version: body.run.version });
      expect([kick.status, kick.body.country]).toEqual([200, 'tr']);
    });

    it('taking a day out and a start at the same moment wait for each other: who comes after it gets the world\'s board', async () => {
      const [first, late] = [await member('TR'), await member('TR')];
      await start(first);
      let started: Awaited<ReturnType<typeof start>> | undefined;
      let waiting: Promise<void> | undefined;
      await db.sql.begin(async (tx) => {
        await tx`UPDATE daily_country_days SET out_at = now() WHERE market = 'tr' AND day = ${TODAY}`;
        waiting = start(late).then((r) => { started = r; });
        await new Promise((done) => { setTimeout(done, 400); });
        expect(started).toBeUndefined();
      });
      await waiting;
      expect(started!.body.country).toBe('world');
      expect(await db.sql`SELECT count(*)::int AS n FROM grid_daily_runs WHERE market = 'tr'`).toEqual([{ n: 1 }]);
    });

    it('a day made anew a moment ago: who starts gets the new one at once; a page that shows another version is told so', async () => {
      const anew = await board();
      await start(await member('TR'));
      // This server has read the old one, and does not know the new one yet.
      const change = (b: Board, version: number) => write((tx) => tx`UPDATE daily_country_days SET content = ${tx.json({ boardId: b.id, checksum: b.checksum })}, content_version = ${version}, updated_at = clock_timestamp() WHERE market = 'tr' AND day = ${TODAY}`);
      const [old] = await db.sql<Array<{ version: string }>>`SELECT content_version::text AS version FROM daily_country_days WHERE market = 'tr' AND day = ${TODAY}`;
      try {
        await change(anew, 901);
        const { status, body } = await start(await member('TR'));
        expect([status, body.country]).toEqual([200, 'tr']);
        expect((await db.sql`SELECT content_version::int AS v FROM grid_daily_runs WHERE id = ${body.run.id}`)[0]!.v).toBe(901);
        // Who met the new one online gets the world's, though this server still knew the old one when they asked.
        const again = await board();
        const met = await user('TR');
        await write((tx) => tx`INSERT INTO football_grid_board_exposures (user_id, board_id, match_id) VALUES (${met}, ${again.id}, ${randomUUID()})`);
        await change(again, 904);
        expect((await start(as(met, 'TR'))).body.country).toBe('world');
        // Also when this server reads the new one between the look and the start.
        await change(boards.tr, 905); forget(); await start(await member('TR'));
        await change(again, 906);
        const between = vi.spyOn(gridDailyCountries, 'mayBegin').mockImplementationOnce(async () => { gridDailyCountries.refresh(); return true; });
        const late = await user('TR');
        await write((tx) => tx`INSERT INTO football_grid_board_exposures (user_id, board_id, match_id) VALUES (${late}, ${again.id}, ${randomUUID()})`);
        expect((await start(as(late, 'TR'))).body.country).toBe('world');
        expect(between).toHaveBeenCalled(); between.mockRestore();
        await change(boards.tr, 902);
        expect((await start(await member('TR'), { contentVersion: 101 })).body.country).toBe('tr');
        await change(anew, 903);
        expect((await start(await member('TR'), { contentVersion: 902 })).status).toBe(409);
      } finally { await change(boards.tr, Number(old!.version)); forget(); }
    });

    it('begun on another server on the day made anew, while this one still knows the old one: a reload, a start and a move all find the run', async () => {
      const ana = await member('TR');
      let { body } = await start(ana);
      const run = body.run.id as string;
      const [old] = await db.sql<Array<{ version: string }>>`SELECT content_version::text AS version FROM daily_country_days WHERE market = 'tr' AND day = ${TODAY}`;
      /** As the other server left it: the day and the run in a version this one has not read. */
      const elsewhere = (version: number) => write(async (tx) => {
        await tx`UPDATE daily_country_days SET content_version = ${version}, updated_at = clock_timestamp() WHERE market = 'tr' AND day = ${TODAY}`;
        await tx`UPDATE grid_daily_runs SET content_version = ${version} WHERE id = ${run}`;
      });
      try {
        await elsewhere(911);
        expect((await request(app).get('/g/current').set(ana).query({ day: TODAY })).body).toMatchObject({ country: 'tr', run: { id: run } });
        await elsewhere(912);
        const again = await start(ana);
        expect([again.status, again.body.country, again.body.run?.id]).toEqual([200, 'tr', run]);
        await elsewhere(913);
        const kick = await move(ana, 'kickoff', { runId: run, version: again.body.run.version });
        expect([kick.status, kick.body.country]).toEqual([200, 'tr']);
        // A page that names a version of its own is told, as ever.
        await elsewhere(914);
        expect((await start(ana, { contentVersion: 913 })).status).toBe(409);
      } finally { await elsewhere(Number(old!.version)); forget(); }
    });

    describe('midnight in the middle of a take-out', () => {
      // A clock of its own for this database: it says what this test wants, also inside a transaction that began before.
      const night = postgres(process.env.DATABASE_URL!, { max: 4, onnotice: () => undefined, connection: { search_path: 'zorq, pg_catalog, public' } as never });
      const at = (offset: string) => night`UPDATE zorq.clock SET ahead = ${offset}::interval`;
      const next = day(1);
      const run = async (tx: typeof night) => tx`INSERT INTO grid_daily_runs (user_id, day, market, content_version, state, closes_at) VALUES (${await user('TR')}, ${next}, 'tr', 940, '{}', now() + interval '2 days')`;
      let trigger = '';
      beforeAll(async () => {
        await night`CREATE SCHEMA zorq`;
        await night`CREATE TABLE zorq.clock AS SELECT interval '0' AS ahead`;
        await night`CREATE FUNCTION zorq.clock_timestamp() RETURNS timestamptz LANGUAGE sql VOLATILE AS 'SELECT pg_catalog.clock_timestamp() + ahead FROM zorq.clock'`;
        trigger = (await night`SELECT pg_get_functiondef('public.daily_country_day_stays'::regproc) AS def`)[0]!.def;
        await night.unsafe(trigger.replaceAll('clock_timestamp()', 'zorq.clock_timestamp()'));
      });
      beforeEach(async () => { await at('0'); await write((tx) => tx`DELETE FROM daily_country_days WHERE day = ${next}`); await storeCountry('tr', next, await board(), 940); });
      afterAll(async () => { await night.unsafe(trigger); await night`DROP SCHEMA zorq CASCADE`; await write((tx) => tx`DELETE FROM daily_country_days WHERE day = ${next}`); await night.end(); });
      const row = async () => (await night`SELECT out_at IS NOT NULL AS out FROM daily_country_days WHERE market = 'tr' AND day = ${next}`)[0];

      it.each([['the clock alone', false], ['a run and the clock', true]])('a take-out that began before midnight and waits for a start after it takes the day out and never deletes it (%s)', async (_, withRun) => {
        const [starts, takes] = [await night.reserve(), await night.reserve()];
        try {
          await takes`BEGIN`;
          // Its clock stands still from here on, for everything that asks now().
          await takes`SELECT now()`;
          await starts`BEGIN`;
          await starts`SELECT 1 FROM daily_country_days WHERE market = 'tr' AND day = ${next} FOR SHARE`;
          const out = takeOutCountryDay(takes as never, { game: 'grid-daily', market: 'tr', day: next }, 'zorq');
          await vi.waitFor(async () => expect((await night`SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE NOT l.granted AND a.datname = current_database()`).length).toBeGreaterThan(0), { timeout: 5_000 });
          await at('1 day');
          if (withRun) await run(starts as never);
          await starts`COMMIT`;
          expect(await out).toBe('out');
          await takes`COMMIT`;
          expect(await row()).toEqual({ out: true });
        } finally { starts.release(); takes.release(); }
      });

      it('a day somebody has a run of is never deleted, whatever the clock says, by nobody', async () => {
        await night.begin((tx) => run(tx as never));
        expect(await night.begin((tx) => takeOutCountryDay(tx as never, { game: 'grid-daily', market: 'tr', day: next }, 'zorq'))).toBe('out');
        await expect(night`DELETE FROM daily_country_days WHERE market = 'tr' AND day = ${next}`).rejects.toThrow(/has opened/);
        await expect(night`UPDATE daily_country_days SET content_version = 5 WHERE market = 'tr' AND day = ${next}`).rejects.toThrow(/has opened/);
        await night`DELETE FROM grid_daily_runs WHERE day = ${next}`;
        await at('1 day');
        await expect(night`DELETE FROM daily_country_days WHERE market = 'tr' AND day = ${next}`).rejects.toThrow(/has opened/);
        await at('0');
        // Still to come and begun by nobody: it can go.
        await night`UPDATE daily_country_days SET out_at = NULL WHERE day = ${next}`;
        expect(await night.begin((tx) => takeOutCountryDay(tx as never, { game: 'grid-daily', market: 'tr', day: next }, 'zorq'))).toBe('again');
        expect(await row()).toBeUndefined();
      });
    });

    it('no country\'s day where the world has none of that date', async () => {
      const [stored] = await db.sql<Array<{ board: Board }>>`DELETE FROM grid_daily_days WHERE day = ${TODAY} RETURNING board`;
      forget();
      try {
        expect((await start(await member('TR'))).status).toBe(404);
        expect(await home(await member('TR'))).not.toHaveProperty('days');
      } finally {
        await db.sql`INSERT INTO grid_daily_days (day, number, content_version, board) VALUES (${TODAY}, 101, 101, ${db.sql.json(stored!.board as never)})`;
        forget();
      }
    });

    it('a table is kept for everybody only when the address alone names it', async () => {
      const ask = async (ip: string, country?: string) => { const { body, headers } = await table({ 'x-test-ip': ip }, country ? { country } : {}); return [body.country, headers['cache-control']]; };
      expect(await ask(IP.TR)).toEqual(['tr', 'private, no-store']);
      for (const ip of [IP.TR, IP.GB]) {
        expect(await ask(ip, 'tr')).toEqual(['tr', 'public, max-age=15']);
        expect(await ask(ip, 'world')).toEqual(['world', 'public, max-age=15']);
      }
    });

    it('a named country without that day, or whose days cannot be read, is not available: never another day under its address', async () => {
      const both = async (country: string) => {
        const answers = [await table({ 'x-test-ip': IP.TR }, { country }), await request(app).get('/g/review').query({ day: day(-1), country })];
        return answers.map((a) => [a.status, a.headers['cache-control'], a.body.top ?? a.body.board]);
      };
      const none = [404, 'private, no-store', undefined];
      expect(await both('ge')).toEqual([none, none]);
      await db.sql`ALTER TABLE daily_country_days RENAME TO daily_country_days_away`;
      try {
        // As on a server that has read none of them yet.
        const cold = createCountryDaily({ game: 'grid-daily', runs: 'grid_daily_runs', label: 'Zorq', index: () => ({}), worldDays: async () => new Map(), compose: () => null, world: {}, service: () => ({}), refreshMs: 1_000 });
        await expect(cold.named('tr', TODAY)).rejects.toThrow('Day not available');
      } finally { await db.sql`ALTER TABLE daily_country_days_away RENAME TO daily_country_days`; }
      forget();
      expect((await both('tr')).map(([status]) => status)).toEqual([200, 200]);
    });

    it('a game without a country\'s day asks and waits for nothing, whatever its switch says; one that had goes on looking for a player\'s run, however slow the database is', async () => {
      const anew = (game = 'grid-daily', runs = 'grid_daily_runs') => createCountryDaily({ game, runs, label: 'Zorq', index: () => ({}), worldDays: async () => new Map(), compose: () => null, world: {}, service: () => ({}), refreshMs: 1_000 });
      const ana = { kind: 'member' as const, userId: await user('TR') };
      await request(app).post('/g/start').set(as(ana.userId, 'TR')).send({ day: TODAY });
      const quick = async <T>(ask: Promise<T>) => { const from = performance.now(); const said = await ask; return [said, performance.now() - from < 200]; };
      const held = await db.sql.reserve();
      // As the migrations leave them: a switch that is there, and off.
      await switches({ 'game.grid-daily.on': false, 'game.football-race.on': false });
      try {
        await held`BEGIN`; await held`LOCK TABLE daily_country_days, football_race_runs IN ACCESS EXCLUSIVE MODE`;
        const race = anew('football-race', 'football_race_runs');
        expect(await quick(race.everHad())).toEqual([false, true]);
        expect(await quick(race.begun(ana, TODAY))).toEqual([null, true]);
        expect(await quick(race.swept())).toEqual([[], true]);
        expect(await quick(anew().everHad())).toEqual([true, true]);
        expect(await quick(anew().begun(ana, TODAY))).toEqual(['tr', true]);
        // A server let in before it could read anything: a moment, and as if there were none.
        countryDailySwitches.forget();
        expect(await quick(anew().everHad())).toEqual([false, false]);
      } finally { await held`ROLLBACK`; held.release(); }
      try {
        // Switched on and off again between two looks: what is on may have a day from then on.
        countryDailySwitches.forget();
        countryDailySwitches.learn([{ key: 'country-days.had', value: [] }, { key: 'local-content.on', value: true }, { key: 'local-content.game.football-race.on', value: true }, { key: 'local-content.game.football-race.cup', value: 'apart' }]);
        countryDailySwitches.learn([{ key: 'country-days.had', value: [] }, { key: 'local-content.game.football-race.on', value: false }]);
        expect(countryDailySwitches.ever('football-race')).toBe(true);
        await db.sql`ALTER TABLE harness.policies RENAME TO policies_away`;
        const loaded = async () => { countryDailySwitches.forget(); await countryDailySwitches.get(); return countryDailySwitches.loaded(); };
        try { expect(await loaded()).toBe(false); } finally { await db.sql`ALTER TABLE harness.policies_away RENAME TO policies`; }
        expect(await loaded()).toBe(true);
        // The table of the days alone cannot be read: the switches are, and what was known of the days stays.
        await switches(ON);
        await db.sql`ALTER TABLE daily_country_days RENAME TO daily_country_days_away`;
        try {
          const { readLocalSwitch } = await import('../../src/modules/daily-challenges/local-questions.js');
          await db.sql`UPDATE harness.policies SET value = 'false' WHERE key = 'local-content.market.ge.on'`;
          await readLocalSwitch();
          expect([...countryDailySwitches.known().markets]).not.toContain('ge');
          expect([countryDailySwitches.known().games.has('grid-daily'), countryDailySwitches.ever('grid-daily')]).toEqual([true, true]);
        } finally { await db.sql`ALTER TABLE daily_country_days_away RENAME TO daily_country_days`; }
        // Two reads at once: the one that was begun before the switch-off comes back last, and changes nothing.
        const on = [{ key: 'local-content.on', value: true }, { key: 'local-content.game.grid-daily.on', value: true }, { key: 'local-content.market.tr.on', value: true }];
        const { withGamesThatHadDays } = await import('../../src/modules/daily/daily.countries.settings.js');
        const off = on.map((r) => ({ ...r, value: false }));
        const before = await withGamesThatHadDays(async () => on), after = await withGamesThatHadDays(async () => off);
        countryDailySwitches.learn(after.rows, after.asked);
        countryDailySwitches.learn(before.rows, before.asked);
        expect(countryDailySwitches.known().games.size).toBe(0);
        // The same when the newer one had to ask a second time, without the days: it counts from then.
        let first: typeof before | undefined, tries = 0;
        const again = await withGamesThatHadDays(async () => {
          if ((tries += 1) === 1) { first = await withGamesThatHadDays(async () => on); throw Object.assign(new Error('zorq'), { code: '42501' }); }
          return off;
        });
        countryDailySwitches.learn(again.rows, again.asked);
        countryDailySwitches.learn(first!.rows, first!.asked);
        expect([tries, countryDailySwitches.known().games.size]).toEqual([2, 0]);
        // Nothing read for ten minutes, and the next read fails: off. One from before that, answering now, does not switch it on.
        countryDailySwitches.forget();
        const old = await withGamesThatHadDays(async () => on);
        await db.sql`ALTER TABLE harness.policies RENAME TO policies_away`;
        try { await countryDailySwitches.get(); } finally { await db.sql`ALTER TABLE harness.policies_away RENAME TO policies`; }
        countryDailySwitches.learn(old.rows, old.asked);
        expect(countryDailySwitches.known().games.size).toBe(0);
        // Seen on without a word about the days, and then off: who began one is still looked for.
        countryDailySwitches.forget();
        countryDailySwitches.learn([{ key: 'country-days.had', value: [] }]);
        expect(countryDailySwitches.ever('grid-daily')).toBe(false);
        countryDailySwitches.learn(on); countryDailySwitches.learn(off);
        expect(countryDailySwitches.ever('grid-daily')).toBe(true);
      } finally { await db.sql`DELETE FROM harness.policies WHERE key = 'local-content.game.football-race.on'`; await switches(ON); forget(); }
    });

    it('a table found by the visitor\'s place stays theirs, also when the switch goes off while it is read', async () => {
      const turkish = gridDailyCountries.of('tr');
      const read = turkish.leaderboard;
      const off = vi.spyOn(turkish, 'leaderboard').mockImplementationOnce(async (...args) => { await switches({ on: false }); return read(...args); });
      const { body, headers } = await table({ 'x-test-ip': IP.TR });
      expect(off).toHaveBeenCalledTimes(1);
      expect([body.country, headers['cache-control']]).toEqual(['tr', 'private, no-store']);
      off.mockRestore();
    });

    it('ranks a player only among those who had the same board; a small table of a country says that it is one', async () => {
      const [ana, bob, cem] = [await member('TR'), await member('TR'), await member('GE')];
      await playOut(ana!, 3); await playOut(bob!, 5); await playOut(cem!, 8);
      const turkish = (await table(ana!)).body;
      expect([turkish.country, turkish.players, turkish.me.rank, turkish.small]).toEqual(['tr', 2, 2, true]);
      const world = (await table(cem!)).body;
      expect([world.country, world.players, world.me.rank, world.small]).toEqual(['world', 1, 1, false]);
      expect((await table({}, { country: 'tr' })).body.players).toBe(2);
      const visitor = await table({ 'x-test-ip': IP.TR });
      expect(visitor.body.country).toBe('tr');
      expect(visitor.headers['cache-control']).toContain('private');
      expect((await table({ 'x-test-ip': IP.TR }, { country: 'tr' })).headers['cache-control']).toContain('public');
      for (let i = 0; i < 8; i += 1) await playOut(await member('TR'), 1);
      gridDailyCountries.refresh();
      expect((await table(ana!)).body).toMatchObject({ players: 10, small: false });
    });

    it('a guest yesterday\'s board of the country of their address, never today\'s', async () => {
      const who = await guest(IP.TR);
      const today = await start(who);
      expect(today.status).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(today.body)).toContain('sign_in_for_today');
      const before = await start(who, { day: day(-1) });
      expect([before.status, before.body.country]).toEqual([200, 'tr']);
      expect((await start(await guest(IP.GB), { day: day(-1) })).body.country).toBe('world');
    });

    it('a closed day is asked for with its country, so that one answer can be kept for everybody', async () => {
      const review = (country?: string) => request(app).get('/g/review').query({ day: day(-1), ...(country && { country }) });
      expect((await review('tr')).body.board.boardId ?? (await review('tr')).body.board.id).toBe(boards.trBefore.id);
      expect((await review()).body.board.boardId ?? (await review()).body.board.id).toBe(boards.worldBefore.id);
      expect((await request(app).get('/g/review').query({ day: TODAY, country: 'tr' })).status).toBe(404);
    });

    it('the home page hears of it only when it is so', async () => {
      const id = await user('TR');
      expect(await home(as(id, 'TR'))).toMatchObject({ country: 'tr', days: ['grid-daily'] });
      expect(await home(await member('GE'))).not.toHaveProperty('days');
      // Yesterday's, which is what a guest can play.
      expect(await home({ 'x-test-ip': IP.TR })).toMatchObject({ country: 'tr', days: ['grid-daily'] });
      expect(await home({ 'x-test-ip': IP.GB })).not.toHaveProperty('days');
      await start(as(id, 'TR'), { country: 'world' });
      expect(await home(as(id, 'TR'))).not.toHaveProperty('days');
    });

    it('accepts a client that knows only the world\'s version, and refuses an old one', async () => {
      expect((await start(await member('TR'), { contentVersion: 101 })).body.country).toBe('tr');
      expect((await start(await member('TR'), { contentVersion: 7 })).status).toBe(409);
    });

    it('a day stays as it was once it has opened; a later one can be changed; no board is two days', async () => {
      await expect(db.sql`UPDATE daily_country_days SET number = 9 WHERE market = 'tr' AND day = ${TODAY}`).rejects.toThrow(/has opened/);
      await expect(db.sql`DELETE FROM daily_country_days WHERE market = 'tr' AND day = ${day(-1)}`).rejects.toThrow(/has opened/);
      await expect(db.sql`UPDATE daily_country_days SET content = content - 'reserved' WHERE market = 'ge' AND day = ${TODAY}`).rejects.toThrow(/has opened/);
      await db.sql`UPDATE daily_country_days SET number = 9 WHERE market = 'tr' AND day = ${day(5)}`;
      await expect(storeCountry('uk', day(6), boards.later, 300)).rejects.toThrow(/uq_daily_country_days_board/);
    });

    it('what was refused there is looked up on the board the player had', async () => {
      const { refusedThere } = await import('../../src/modules/harness/harness.player-refusals.js');
      const id = await user('TR');
      await start(as(id, 'TR'));
      const gap = async (key: string, typed: string) => {
        const [g] = await db.sql<Array<{ id: string }>>`INSERT INTO content_gaps (game, mode, board_key, context_fp, norm, verdict) VALUES ('grid_daily', 'daily', ${key}, 'x', ${typed}, 'miss') RETURNING id`;
        await db.sql`INSERT INTO content_gap_days (gap_id, day, count) VALUES (${g!.id}, (now() AT TIME ZONE 'Asia/Tbilisi')::date, 1)`;
      };
      await gap(`${boards.tr.id}#4`, 'zorq turkish'); await gap(`${boards.world.id}#4`, 'zorq world');
      const report = async (userId: string) => (await db.sql<Array<{ id: string }>>`INSERT INTO game_reports (game, place, context, round, kind, comment, locale, user_id) VALUES ('grid-daily', 'daily', ${TODAY}, 4, 'other', 'zorq', 'tr', ${userId}) RETURNING id`)[0]!.id;
      expect(await refusedThere(db.sql, await report(id))).toEqual(['zorq turkish']);
      expect(await refusedThere(db.sql, await report(await user('GE')))).toEqual(['zorq world']);
    });
  });

  describe('who fills the days, and what is left for online play', () => {
    const days = () => db.sql<Array<{ market: string; day: string; id: string; reserved: boolean }>>`SELECT market, day::text AS day, content->>'boardId' AS id, jsonb_exists(content, 'reserved') AS reserved FROM daily_country_days ORDER BY market, day`;
    beforeEach(async () => {
      await empty();
      await policy('days.grid-daily.store', true); await policy('days.grid-daily.ahead', 5);
      await switches({ ...ON, 'market.uk.on': false });
      for (let n = 1; n <= 20; n += 1) await storeWorld(day(n), { id: randomUUID(), checksum: `world-${String(n).padStart(32, '0')}` }, n);
    });
    const worldless = (...ns: number[]) => db.sql`DELETE FROM grid_daily_days WHERE day = ANY(${ns.map(day)}::date[])`;
    afterAll(async () => { await db.sql`DELETE FROM harness.policies WHERE key IN ('days.grid-daily.store', 'days.grid-daily.ahead')`; await switches({ on: false }); });
    const many = async (n: number, over: Parameters<typeof board>[0] = {}) => { const out: Board[] = []; for (let i = 0; i < n; i += 1) out.push(await board({ ...over, familiarity: 90 - i })); return out; };

    it('writes nothing while a switch is off, and for no country without boards', async () => {
      await many(9);
      for (const off of ['on', 'game.grid-daily.on', 'market.tr.on']) {
        await switches({ ...ON, [off]: false });
        expect(await buildCountryGridDays('test'), off).toEqual({});
      }
      await switches(ON); await policy('days.grid-daily.store', false);
      expect(await buildCountryGridDays('test')).toEqual({});
      expect(await days()).toEqual([]);
    });

    it('from tomorrow on, the best boards first, two thirds of them at most, and a second round changes nothing', async () => {
      const boards = await many(6);
      expect(daysOfBoards(6, 0)).toBe(4); expect(daysOfBoards(6, 5)).toBe(0);
      expect(await buildCountryGridDays('test')).toEqual({ tr: 4 });
      const stored = await days();
      expect(stored.map((d) => [d.market, d.day, d.id, d.reserved])).toEqual([1, 2, 3, 4].map((n) => ['tr', day(n), boards[n - 1]!.id, false]));
      expect(await buildCountryGridDays('test')).toEqual({});
      expect(await days()).toEqual(stored);
    });

    it('not a board that is a day of the world already, too hard, being played, or unknown to the judge; one many people met comes last', async () => {
      const [world, hard, live, known, unjudged, fine, ...more] = await many(12);
      await db.sql`UPDATE grid_daily_days SET board = ${db.sql.json({ boardId: world!.id, checksum: world!.checksum })} WHERE day = ${day(3)}`;
      await db.sql`UPDATE football_grid_board_difficulty SET score = 0.2 WHERE board_id = ${hard!.id}`;
      await playing(live!);
      for (let i = 0; i < 21; i += 1) await write(async (tx) => tx`INSERT INTO football_grid_board_exposures (user_id, board_id, match_id) VALUES (${randomUUID()}, ${known!.id}, ${randomUUID()})`);
      await write(async (tx) => {
        const version = randomUUID();
        await tx`INSERT INTO football_grid_judge_versions (id, label, status, ready_at, activated_at) VALUES (${version}, 'zorq', 'active', now(), now())`;
        for (const b of [world, hard, live, known, fine, ...more]) await tx`INSERT INTO football_grid_board_certifications (judge_version_id, board_id, status) VALUES (${version}, ${b!.id}, 'certified')`;
      });
      await policy('days.grid-daily.ahead', 20);
      await buildCountryGridDays('test');
      const ids = (await days()).map((d) => d.id);
      expect(ids).toEqual([fine!.id, ...more.slice(0, 5).map((b) => b.id)]);
      for (const b of [world, hard, live, unjudged]) expect(ids).not.toContain(b!.id);
      expect(ids).toHaveLength(6);
    });

    it('only beside a day the world has, and at most two thirds of the boards that can be played', async () => {
      const boards = await many(12);
      await worldless(2);
      for (const b of boards.slice(0, 8)) await write((tx) => tx`INSERT INTO football_grid_content_quarantines (release_id, board_id, action, reason, actor) VALUES (${RELEASE}, ${b.id}, 'disable', 'zorq', 'test')`);
      // Four are left to play: two of them may become days.
      expect(await buildCountryGridDays('test')).toEqual({ tr: 2 });
      expect((await days()).map((d) => [d.day, d.id])).toEqual([[day(1), boards[8]!.id], [day(3), boards[9]!.id]]);
      await write((tx) => tx`DELETE FROM football_grid_content_quarantines`);
    });

    it('gives a country no board that asks what the days around it ask, and leaves such a day to the world', async () => {
      await policy('days.grid-daily.ahead', 3);
      const first = await board({ familiarity: 90, clues: ['A', 'B', 'C', 'D'] });
      const again = await board({ familiarity: 80, clues: ['A', 'B', 'C', 'D'] });
      const other = await board({ familiarity: 70 });
      for (let i = 0; i < 3; i += 1) await board({ familiarity: 60, clues: ['A', 'B', 'C', 'D'] });
      expect(await buildCountryGridDays('test')).toEqual({ tr: 2 });
      expect((await days()).map((d) => [d.day, d.id])).toEqual([[day(1), first.id], [day(2), other.id]]);
      // Another board comes: the day that was left gets it. What was taken out is not held against it.
      const fresh = await board({ familiarity: 10 });
      expect(await buildCountryGridDays('test')).toEqual({ tr: 1 });
      expect((await days()).map((d) => d.id)).toEqual([first.id, other.id, fresh.id]);
      expect((await days()).map((d) => d.id)).not.toContain(again.id);
    });

    it('begins with the boards players get furthest on', async () => {
      await policy('days.grid-daily.ahead', 2);
      await many(3, { score: 0.6 });
      const [better, best] = [await board({ familiarity: 20, score: 0.8 }), await board({ familiarity: 10, score: 0.9 })];
      expect(await buildCountryGridDays('test')).toEqual({ tr: 2 });
      expect((await days()).map((d) => d.id)).toEqual([best.id, better.id]);
    });

    it('a day whose board is no id stops nobody: it is left out, and said once', async () => {
      await many(9); await db.sql`DELETE FROM harness.events WHERE type = 'day_build'`;
      await db.sql`UPDATE grid_daily_days SET board = '{"boardId": "zorq"}' WHERE day = ${day(2)}`;
      await db.sql`INSERT INTO daily_country_days (game, market, day, number, content_version, content) VALUES ('grid-daily', 'tr', ${day(1)}, 1, 7, '{"boardId": "", "checksum": "zorq"}')`;
      expect(await buildCountryGridDays('test')).toEqual({ tr: 4 });
      await buildGridDays('test'); await buildCountryGridDays('test');
      expect((await db.sql`SELECT message FROM harness.events WHERE type = 'day_build' AND level = 'warn'`).map((e) => e.message)).toEqual([`Daily Tic Tac Toe: these days name no board and are left out: TR ${day(1)}, ${day(2)}`]);
    });

    it('the world never goes without a board, and gets another one than the day before where there is one', async () => {
      await db.sql`DELETE FROM grid_daily_days`; await policy('days.grid-daily.ahead', 2);
      const same = ['A', 'B', 'C', 'D'];
      const first = await board({ theme: 'european', familiarity: 90, clues: same });
      const second = await board({ theme: 'european', familiarity: 80, clues: same });
      const other = await board({ theme: 'european', familiarity: 70 });
      expect(await buildGridDays('test')).toHaveLength(3);
      expect((await db.sql`SELECT board->>'boardId' AS id FROM grid_daily_days ORDER BY day`).map((d) => d.id)).toEqual([first.id, other.id, second.id]);
    });

    it('publishes the days of every country at once in a second, however many boards there are', async () => {
      await switches(ON);
      await write((tx) => tx`INSERT INTO football_grid_boards (id, release_id, version, row_criteria, column_criteria, difficulty, familiarity_score, canonical_checksum, approved_by, published_at, theme)
        SELECT gen_random_uuid(), ${RELEASE}, 1, ARRAY[gen_random_uuid(), gen_random_uuid(), gen_random_uuid()], ARRAY[gen_random_uuid(), gen_random_uuid(), gen_random_uuid()], 'easy', 50, 'many-' || lpad(i::text, 40, '0'), 'test', now(), 'italy' FROM generate_series(1, 45000) i`);
      await db.sql`ANALYZE football_grid_boards`;
      await db.sql`DELETE FROM grid_daily_days`;
      await db.sql`INSERT INTO grid_daily_days (day, number, content_version, board) SELECT ${TODAY}::date + i, i, i, jsonb_build_object('boardId', gen_random_uuid()::text, 'checksum', 'world-' || lpad(i::text, 40, '0')) FROM generate_series(1, 60) i`;
      await db.sql`INSERT INTO daily_country_days (game, market, day, number, content_version, content)
        SELECT 'grid-daily', m.market, ${TODAY}::date + ((b.n - 1) % 60 + 1)::int, 1, b.n, jsonb_build_object('boardId', b.id::text, 'checksum', b.checksum, 'reserved', 'zorq-dead')
          FROM (SELECT id, canonical_checksum AS checksum, row_number() OVER (ORDER BY canonical_checksum) AS n FROM football_grid_boards WHERE theme = 'italy' LIMIT 180) b
          JOIN (VALUES (0, 'tr'), (1, 'uk'), (2, 'ge')) AS m(k, market) ON m.k = (b.n - 1) / 60`;
      await policy('days.grid-daily.ahead', 60);
      const began = performance.now();
      const got = await buildCountryGridDays('test');
      const first = performance.now() - began;
      expect(got).toEqual({ tr: 60, uk: 60, ge: 60 });
      // And the look at the stored ones that every round begins with.
      await buildCountryGridDays('test');
      expect([first, performance.now() - began - first].map((ms) => ms < 1_500)).toEqual([true, true]);
    }, 60_000);

    it('a reservation a dead run left behind is not published when its board was switched off, or is no longer filled, since', async () => {
      const [off, unfilled, ...boards] = await many(14);
      await storeCountry('tr', day(1), off!, 900, { reserved: 'zorq-dead' }); await storeCountry('tr', day(2), unfilled!, 901, { reserved: 'zorq-dead' });
      await write((tx) => tx`INSERT INTO football_grid_content_quarantines (release_id, board_id, action, reason, actor) VALUES (${RELEASE}, ${off!.id}, 'disable', 'zorq', 'test')`);
      await write(async (tx) => {
        const version = randomUUID();
        await tx`INSERT INTO football_grid_judge_versions (id, label, status, ready_at, activated_at) VALUES (${version}, 'zorq', 'active', now(), now())`;
        for (const b of [off, unfilled, ...boards]) await tx`INSERT INTO football_grid_board_certifications (judge_version_id, board_id, status) VALUES (${version}, ${b!.id}, ${b === unfilled ? 'rejected' : 'certified'})`;
      });
      await buildCountryGridDays('test');
      const now = await days();
      expect(now.map((d) => d.id)).toEqual(expect.not.arrayContaining([off!.id]));
      expect(now.map((d) => d.id)).toEqual(expect.not.arrayContaining([unfilled!.id]));
      expect(now.slice(0, 2).map((d) => [d.day, d.reserved])).toEqual([[day(1), false], [day(2), false]]);
      await write((tx) => tx`DELETE FROM football_grid_content_quarantines`);
    });

    it('a reservation a dead run left behind goes back to online play, also when everything was switched off since', async () => {
      const [held] = await many(1);
      await storeCountry('tr', day(1), held!, 900, { reserved: 'zorq-dead' });
      await switches({ on: false });
      try { expect(await buildCountryGridDays('test')).toEqual({}); } finally { await switches({ on: true }); }
      expect((await days()).map((d) => d.id)).not.toContain(held!.id);
    });

    it('a board somebody switches off between the check and the publishing is not published', async () => {
      const [off, slow, ...boards] = await many(14);
      await storeCountry('tr', day(1), off!, 900, { reserved: 'zorq-dead' }); await storeCountry('tr', day(2), slow!, 901, { reserved: 'zorq-dead' });
      const disable = (b: Board) => write((tx) => tx`INSERT INTO football_grid_content_quarantines (release_id, board_id, action, reason, actor) VALUES (${RELEASE}, ${b.id}, 'disable', 'zorq', 'test')`);
      await disable(off!);
      const own = postgres(process.env.DATABASE_URL!, { max: 4, onnotice: () => undefined });
      const [older, holds] = [await own.reserve(), await own.reserve()];
      try {
        // The filler waits for every transaction older than its take-over. This one gives the time to hold the day it will want to drop.
        await older`BEGIN`; await older`SELECT 1 FROM grid_daily_days LIMIT 1`;
        const filling = buildCountryGridDays('test');
        await vi.waitFor(async () => expect((await own`SELECT content->>'reserved' AS by FROM daily_country_days WHERE day = ${day(1)}`)[0]!.by).not.toBe('zorq-dead'), { timeout: 5_000 });
        await holds`BEGIN`; await holds`SELECT 1 FROM daily_country_days WHERE day = ${day(1)} FOR UPDATE`;
        await older`COMMIT`;
        await vi.waitFor(async () => expect((await own`SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE NOT l.granted AND a.datname = current_database()`).length).toBeGreaterThan(0), { timeout: 8_000 });
        // It has looked at the second day, and stands at the first.
        await disable(slow!);
        await holds`COMMIT`;
        await filling;
        const ids = (await days()).map((d) => d.id);
        for (const b of [off, slow]) expect(ids).not.toContain(b!.id);
        expect((await days()).every((d) => !d.reserved)).toBe(true);
        expect(ids.some((id) => boards.some((b) => b.id === id))).toBe(true);
      } finally { older.release(); holds.release(); await own.end(); await write((tx) => tx`DELETE FROM football_grid_content_quarantines`); }
    }, 30_000);

    it('a board that turns out wrong after it was stored: a coming day gets another one by itself, an opened one is taken out', async () => {
      const boards = await many(12);
      expect(await buildCountryGridDays('test')).toEqual({ tr: 5 });
      const [first, second, third, ...more] = await days();
      const open = await board({ familiarity: 10 });
      await storeCountry('tr', TODAY, open, 900);
      const off = (id: string) => write((tx) => tx`INSERT INTO football_grid_content_quarantines (release_id, board_id, action, reason, actor) VALUES (${RELEASE}, ${id}, 'disable', 'zorq', 'test')`);
      await off(first!.id); await off(open.id);
      // The answers in use now: one board they do not fill, one with a pointless square, and one nobody has checked yet.
      await write(async (tx) => {
        const version = randomUUID();
        await tx`INSERT INTO football_grid_judge_versions (id, label, status, ready_at, activated_at) VALUES (${version}, 'zorq', 'active', now(), now())`;
        for (const b of boards) if (b.id !== more[0]!.id) await tx`
          INSERT INTO football_grid_board_certifications (judge_version_id, board_id, status, metrics) VALUES (${version}, ${b.id}, ${b.id === second!.id ? 'rejected' : 'certified'}, ${tx.json(b.id === third!.id ? { dealable: false } : {})})`;
      });
      expect(await buildCountryGridDays('test')).toEqual({ tr: 3 });
      const now = (await days()).filter((d) => d.day !== TODAY);
      for (const d of [first, second, third]) expect(now.map((x) => x.id)).not.toContain(d!.id);
      expect(now.map((d) => d.day)).toEqual([1, 2, 3, 4, 5].map(day));
      // The others stay as they were, also the one nobody has checked.
      expect(now.slice(-2)).toEqual(more);
      expect((await db.sql`SELECT day::text AS day FROM daily_country_days WHERE out_at IS NOT NULL`).map((d) => d.day)).toEqual([TODAY]);
      expect(await buildCountryGridDays('test')).toEqual({});
      await write((tx) => tx`DELETE FROM football_grid_content_quarantines`);
    });

    it('wishes for the world\'s days and the country\'s own days take from one allowance; what does not fit is said', async () => {
      await many(6); await many(8, { theme: 'european' });
      const wish = async (n: number) => (await db.sql<Array<{ id: string }>>`INSERT INTO harness.day_wishes (game, market, amount, requested_by) VALUES ('grid-daily', 'tr', ${n}, 'Ann') RETURNING id`)[0]!.id;
      const turkish = async () => (await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM grid_daily_boards g JOIN football_grid_boards b ON b.id::text = g.board_id WHERE b.theme = 'turkey'`)[0]!.n;
      const clear = async () => { await db.sql`DELETE FROM harness.day_wish_days`; await db.sql`DELETE FROM harness.day_wishes`; await db.sql`DELETE FROM harness.events WHERE type = 'day_build'`; };
      await clear();
      const { contentWishes } = await import('../../src/modules/harness/harness.wishes.js');
      const left = async () => (await contentWishes.desk()).games['grid-daily']!.offer.markets!.find((m) => m.market === 'tr')?.left ?? 0;
      expect(await left()).toBe(4);
      // The country's own days take three of the four that may become one.
      await policy('days.grid-daily.ahead', 3);
      expect(await buildCountryGridDays('test')).toEqual({ tr: 3 });
      const id = await wish(2);
      await db.sql`DELETE FROM grid_daily_days WHERE day > ${day(3)}`; await storeWorld(TODAY, { id: randomUUID(), checksum: 'w'.repeat(40) }, 1);
      await buildGridDays('test');
      expect(await turkish()).toBe(4);
      expect(await db.sql`SELECT plain FROM harness.day_wish_days WHERE wish_id = ${id} ORDER BY plain`).toEqual([{ plain: false }, { plain: true }]);
      expect((await db.sql<Array<{ message: string }>>`SELECT message FROM harness.events WHERE type = 'day_build' AND level = 'warn'`).map((e) => e.message)).toEqual([expect.stringMatching(/not enough boards for TR\. 1 of the days asked for gets a board like any other day/)]);
      await clear();
    });

    it('while the countries\' days are off a wish takes boards as it always did', async () => {
      await many(6);
      await switches({ ...ON, 'game.grid-daily.on': false });
      await db.sql`INSERT INTO harness.day_wishes (game, market, amount, requested_by) VALUES ('grid-daily', 'tr', 6, 'Ann')`;
      await db.sql`DELETE FROM grid_daily_days`; await policy('days.grid-daily.ahead', 5);
      expect(await buildGridDays('test')).toHaveLength(6);
      expect((await db.sql`SELECT count(*)::int AS n FROM harness.day_wish_days WHERE NOT plain`)[0]!.n).toBe(6);
      await db.sql`DELETE FROM harness.day_wish_days`; await db.sql`DELETE FROM harness.day_wishes`;
    });

    it('two servers at once: each day once, each board once, nothing left half done', async () => {
      await many(12);
      const got = await Promise.all([buildCountryGridDays('one'), buildCountryGridDays('two'), buildCountryGridDays('three')]);
      expect(got.reduce((n, g) => n + (g.tr ?? 0), 0)).toBe(5);
      const stored = await days();
      expect(stored.map((d) => d.day)).toEqual([1, 2, 3, 4, 5].map(day));
      expect(new Set(stored.map((d) => d.id)).size).toBe(5);
      expect(stored.some((d) => d.reserved)).toBe(false);
    }, 30_000);

    it('a match that picked a board before it was reserved keeps it, and none that starts later gets a reserved one', async () => {
      const boards = await many(6);
      await policy('days.grid-daily.ahead', 3);
      let filled: Promise<Record<string, number>> | undefined;
      let over = false;
      const later = new Set<string | null>();
      const picked = await db.sql.begin(async (tx) => {
        const id = await footballGridRepo.selectBoardIdForUsers(tx as never, [], 'turkey', boards.slice(1).map((b) => b.id)) as string;
        filled = buildCountryGridDays('test').finally(() => { over = true; });
        for (let i = 0; i < 100 && (await days()).length === 0; i += 1) await new Promise((done) => { setTimeout(done, 20); });
        // Reserved, and waiting for this very transaction.
        const held = (await days()).filter((d) => d.reserved).map((d) => d.id);
        expect(held).toContain(id); expect(held).toHaveLength(3);
        for (let i = 0; i < 6; i += 1) later.add(await db.sql.begin((other) => footballGridRepo.selectBoardIdForUsers(other as never, [], 'turkey')) as string | null);
        expect([...later].filter((x) => x && held.includes(x))).toEqual([]);
        expect(over).toBe(false);
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`INSERT INTO football_grid_matches (match_id, pairing_token, board_id, content_release_id, alias_release_id, resolver_policy_version, board_checksum, status, phase, origin, opener_user_id)
          VALUES (${randomUUID()}, ${randomUUID()}, ${id}, ${RELEASE}, ${RELEASE}, 1, ${boards[0]!.checksum}, 'active', 'turn', 'random', ${randomUUID()})`;
        return id;
      }) as string;
      expect(await filled).toEqual({ tr: 3 });
      const stored = await days();
      expect(stored).toHaveLength(3);
      expect(stored.map((d) => d.id)).not.toContain(picked);
      expect(stored.some((d) => d.reserved)).toBe(false);
    }, 30_000);

    it('a board somebody started to play in the meantime is given back, and the day gets another one', async () => {
      const boards = await many(6);
      await policy('days.grid-daily.ahead', 1);
      // Reserved by a run that died; meanwhile a match stands on it. And one whose day has begun since.
      await storeCountry('tr', day(1), boards[0]!, 5, { reserved: randomUUID() });
      await db.sql.begin(async (tx) => { await tx`SET LOCAL session_replication_role = replica`; await tx`INSERT INTO daily_country_days (game, market, day, number, content_version, content) VALUES ('grid-daily', 'tr', ${TODAY}, 1, 6, ${db.sql.json({ boardId: boards[5]!.id, checksum: boards[5]!.checksum, reserved: 'x' })})`; });
      await playing(boards[0]!);
      expect(await buildCountryGridDays('test')).toEqual({ tr: 1 });
      expect((await days()).map((d) => [d.day, d.id, d.reserved])).toEqual([[day(1), boards[1]!.id, false]]);
    });

    it('online play, its counters in HQ and the world\'s days leave a country\'s boards alone, from the moment they are reserved', async () => {
      const [a, b] = await many(2, { theme: 'european' });
      await storeCountry('tr', day(1), a!, 5, { reserved: randomUUID() });
      const dealt = new Set<string | null>();
      for (let i = 0; i < 8; i += 1) dealt.add(await db.sql.begin((tx) => footballGridRepo.selectBoardIdForUsers(tx as never, [], 'european')) as string | null);
      expect([...dealt]).toEqual([b!.id]);
      expect(await ticTacToeBoards(['european'])).toMatchObject([{ theme: 'european', boards: 1, all: 2 }]);
      await policy('days.grid-daily.ahead', 1);
      await db.sql`DELETE FROM grid_daily_days`;
      expect(await buildGridDays('test')).toHaveLength(1);
      expect((await db.sql`SELECT board->>'boardId' AS id FROM grid_daily_days`).map((r) => r.id)).toEqual([b!.id]);
    });
  });

  it('the migration can be taken back while nobody has played, and run again', async () => {
    const file = (path: string) => readFile(new URL(`../../supabase/${path}`, import.meta.url), 'utf8');
    const shape = async () => JSON.stringify(await db.sql`SELECT column_name, column_default, is_nullable FROM information_schema.columns WHERE table_name = 'grid_daily_runs' ORDER BY 1`) + (await db.sql`SELECT pg_get_functiondef('public.daily_country_day_stays()'::regprocedure) AS f, pg_get_viewdef('public.grid_daily_boards'::regclass) AS v`)[0]!.v;
    await empty();
    const before = await shape();
    const { default: connect } = await import('postgres');
    const own = connect(process.env.DATABASE_URL!, { max: 1, onnotice: () => undefined });
    try {
      const run = async (path: string) => { const text = await file(path); 
      if (!path.startsWith('rollbacks/')) { await own.begin((tx) => tx.unsafe(text)); return; }
      // By hand, as in the release paper: a transaction of its own, and a second time it changes nothing.
      await own.unsafe(text).catch(async (error) => { await own.unsafe('ROLLBACK'); throw error; });
      await own.unsafe(text);
    };
      await run('rollbacks/20270102100000_daily_boards_of_a_country_rollback.sql');
      expect(await own`SELECT 1 FROM information_schema.columns WHERE table_name = 'grid_daily_runs' AND column_name = 'market'`).toHaveLength(0);
      await run('migrations/20270102100000_daily_boards_of_a_country.sql');
      expect((await own`SELECT convalidated AS v FROM pg_constraint WHERE conname = 'chk_grid_daily_runs_market'`)[0]!.v).toBe(false);
      await run('migrations/20270102100100_daily_boards_of_a_country_validate.sql');
      expect((await own`SELECT convalidated AS v FROM pg_constraint WHERE conname = 'chk_grid_daily_runs_market'`)[0]!.v).toBe(true);
    } finally { await own.end(); }
    expect(await shape()).toBe(before);
  });
});
