import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import 'express-async-errors';
import express from 'express';
import postgres from 'postgres';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';
import { closeServer, listenOnLoopback } from '../http/loopback-server.js';
import { throwaway } from './desk-line.js';

// Football Top 10 with a list of the player's country on Wednesdays: who makes it, when there is none, who gets it, and that a wrong one goes
// by itself. Real PostgreSQL with every migration, invented footballers and lists.

const url = process.env.COUNTRY_TOP10_TEST_DATABASE_URL;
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
const { text, word } = await import('../hq/daily-makers.fixtures.js');
const { tenableDailyRoutes } = await import('../../src/http/routes/tenable-daily.routes.js');
const { localContentRoutes } = await import('../../src/http/routes/local-content.routes.js');
const { errorHandler } = await import('../../src/http/middleware/error-handler.js');
const { tenableCountries } = await import('../../src/modules/tenable-daily/tenable-daily.countries.js');
const { tenableDailyContent } = await import('../../src/modules/tenable-daily/tenable-daily.service.js');
const { tenableListSchema } = await import('../../src/modules/tenable/tenable.content.js');
const { countryDailySwitches } = await import('../../src/modules/daily/daily.countries.settings.js');
const { buildCountryTop10, forgetTop10Rests, HELD_TOP10, LEAST_WEEKS, seeds } = await import('../../src/modules/harness/harness.days.top10.countries.js');
const { correctCountryDays, lookAtCountryDays } = await import('../../src/modules/harness/harness.days.out.js');
const { seedDays } = await import('../../src/modules/tenable/tenable.seed.js');
const { drawnDays } = await import('../../src/modules/harness/harness.days.drawn.js');
const { weekReadingOf } = await import('../../src/modules/harness/harness.days.week.js');
const { homeStock } = await import('../../src/modules/harness/harness.home-stock.js');
const { releaseDay } = await import('../../src/modules/daily/daily.calendar.js');
const { readSeason } = await import('../../src/modules/season-awards/season-awards.sources.js');

const server = express().use(express.json()).use('/t', tenableDailyRoutes).use('/local', localContentRoutes).use(errorHandler as never);
/** On an address of this Mac alone: another program can hold the same port on the others. */
let app: Server;
const TEN = '2026-01-02-invented';
const idOf = (i: number) => `00000000-0000-4000-8000-${String(600_000 + i).padStart(12, '0')}`;
// Every name once: two that sound the same would be one answer.
const men = Array.from({ length: 700 }, (_, i) => ({ id: idOf(i), name: `${word(i % 140)} ${word(139 - (i % 140))}${['ov', 'ini', 'sson', 'berg', 'aldo'][Math.floor(i / 140)]}` }));
let from = 0;
/** An invented list; no two share a name. */
const ten = (tier: string) => { from = (from + 10) % 700; return { kind: 'player', tier, title: text(`Invented ten ${from}`), note: null, asOf: null, slots: men.slice(from, from + 10).map((m, i) => ({ eid: m.id, figure: { value: 40 - i, unit: 'goals' } })) }; };
const asDay = (key: string, list: object) => ({ ...list, id: key, topicKey: key, release: TEN, matcher: 1 });
const policy = (key: string, value: unknown) => sql`INSERT INTO harness.policies (key, value) VALUES (${key}, ${sql.json(value as never)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
const switches = async (values: Record<string, unknown>) => {
  for (const [key, value] of Object.entries(values)) { if (value === undefined) await sql`DELETE FROM harness.policies WHERE key = ${`local-content.${key}`}`; else await policy(`local-content.${key}`, value); }
  countryDailySwitches.forget(); await countryDailySwitches.get();
};
const ON = { on: true, 'game.tenable.on': true, 'game.tenable.cup': 'counts', 'market.tr.on': true, 'market.ge.on': true, 'market.es.on': false };
const forget = () => { tenableDailyContent.invalidate(); tenableCountries.refresh(); };

describe.skipIf(!url)('Top 10 with a list of the player\'s country once a week', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    expect((await sql`SELECT current_database() AS name`)[0]!.name).toBe(new URL(url!).pathname.slice(1));
    await sql`INSERT INTO wordgame_releases (id, fingerprint, matcher_version, players) VALUES (${TEN}, 'invented-ten', 1, ${men.length}) ON CONFLICT DO NOTHING`;
    await sql`INSERT INTO wordgame_players ${sql(men.map((p) => ({ release_id: TEN, pid: p.id, name: p.name, game_name: p.name.toLowerCase(), fame: 50, aliases: [] as string[] })))} ON CONFLICT DO NOTHING`;
    app = await listenOnLoopback(server);
  }, 60_000);
  afterAll(async () => { await closeServer(app); await disconnectDb(); });
  const empty = async () => {
    await sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      for (const t of ['daily_country_days', 'tenable_runs', 'tenable_days', 'tenable_content_ledger', 'harness.top_lists', 'harness.day_readings', 'harness.jobs', 'harness.day_wish_days', 'harness.day_wishes']) await tx.unsafe(`DELETE FROM ${t}`);
      await tx`DELETE FROM room_pool WHERE game = 'tenable'`;
    });
    forget(); forgetTop10Rests();
  };

  describe('making them', () => {
    // A Monday.
    const NOW = new Date('2027-03-01T15:00:00Z');
    const WEDNESDAYS = ['2027-03-03', '2027-03-10', '2027-03-17', '2027-03-24', '2027-03-31'];
    /** How hard the world's list of each Wednesday is. */
    const TIERS = ['medium', 'easy', 'medium', 'hard', 'medium'];
    const wait = async (key: string, tier: string, about = 'league:tr1') => sql`INSERT INTO harness.top_lists (topic_key, family, about, list) VALUES (${key}, ${key}, ${sql.array([about])}, ${sql.json(ten(tier) as never)})`;
    const stored = async () => (await sql<Array<{ market: string; day: string; topic: string; tier: string }>>`SELECT market, day::text AS day, content->>'topicKey' AS topic, content->>'tier' AS tier FROM daily_country_days ORDER BY market, day`);
    const build = () => buildCountryTop10('test', NOW);
    beforeEach(async () => {
      await empty();
      for (let i = 1; i <= 30; i += 1) {
        const day = new Date(Date.parse('2027-03-01T00:00:00Z') + i * 86_400_000).toISOString().slice(0, 10);
        const list = asDay(`world-${i}`, ten(TIERS[WEDNESDAYS.indexOf(day)] ?? 'easy'));
        await sql`INSERT INTO tenable_days (day, number, content_version, list) VALUES (${day}, ${i}, ${i}, ${sql.json(list as never)})`;
        await sql`INSERT INTO tenable_content_ledger (side, list_id, topic_key, kind, eids, day) VALUES ('day', ${list.id}, ${list.id}, 'player', ${sql.array(ten('easy').slots.map((s) => s.eid))}, ${day})`;
      }
      await policy('days.tenable.store', true); await policy('days.tenable.ahead', 30); await policy('days.tenable.judge', false);
      vi.spyOn(seeds, 'next').mockReturnValue(7);
      await switches(ON);
    });

    it('on Wednesdays only, as hard as the world\'s list of that day; no list twice, and none of them is left for the world or a room', async () => {
      for (const [key, tier] of [['tr-m1', 'medium'], ['tr-m2', 'medium'], ['tr-e', 'easy'], ['tr-e2', 'easy']] as const) await wait(key, tier);
      await wait('world-list', 'medium', 'league:gb1');
      expect(await build()).toEqual({ tr: ['2027-03-03', '2027-03-10', '2027-03-17'] });
      const made = await stored();
      expect(made.map((d) => [d.day, d.tier])).toEqual([['2027-03-03', 'medium'], ['2027-03-10', 'easy'], ['2027-03-17', 'medium']]);
      expect(new Set(made.map((d) => d.topic)).size).toBe(3);
      expect(made.every((d) => d.topic.startsWith('tr-'))).toBe(true);
      for (const { content } of await sql`SELECT content FROM daily_country_days`) expect(tenableListSchema.safeParse(content).success).toBe(true);
      expect(await sql`SELECT topic_key AS topic, day FROM tenable_content_ledger WHERE topic_key LIKE 'tr-%' ORDER BY 1`).toEqual(made.map((d) => ({ topic: d.topic, day: null })).sort((a, b) => (a.topic < b.topic ? -1 : 1)));
      forgetTop10Rests();
      expect(await build()).toEqual({});
      expect(await stored()).toEqual(made);
      // The world's next days find only what is left.
      await sql`DELETE FROM tenable_days WHERE day > '2027-03-26'`;
      await drawnDays.build('tenable', 'test', NOW);
      const later = (await sql`SELECT list->>'topicKey' AS topic FROM tenable_days WHERE day > '2027-03-26'`).map((r) => r.topic as string);
      expect(later.length).toBeGreaterThan(0);
      expect(later.filter((t) => made.some((d) => d.topic === t))).toEqual([]);
      const { lines } = await homeStock('2027-03-01');
      expect(lines.find((l) => l.game === 'tenable' && l.market === 'tr')).toMatchObject({ share: 'day', on: true, ready: 3, days: 21, missing: { items: 2 } });
    });

    it(`none for a country with fewer lists than for ${LEAST_WEEKS} weeks, none while a switch is off or the owner has not said how it counts`, async () => {
      for (const key of ['tr-1', 'tr-2', 'tr-3']) await wait(key, 'medium');
      expect(await build()).toEqual({});
      forgetTop10Rests();
      await wait('tr-4', 'medium');
      for (const off of [{ on: false }, { 'game.tenable.on': false }, { 'market.tr.on': false }, { 'game.tenable.cup': undefined }]) {
        await switches({ ...ON, ...off });
        expect(await build(), JSON.stringify(off)).toEqual({});
      }
      await switches(ON); await policy('days.tenable.store', false);
      expect(await build()).toEqual({});
      await policy('days.tenable.store', true);
      // Three Wednesdays are of its level; the fourth list waits. Georgia has no list at all.
      expect(await build()).toEqual({ tr: ['2027-03-03', '2027-03-17', '2027-03-31'] });
    });

    it('only beside a published day of the world, and made anew when that one is harder or easier by now', async () => {
      for (const key of ['tr-1', 'tr-2', 'tr-3', 'tr-4', 'tr-5']) await wait(key, 'medium');
      await sql`DELETE FROM tenable_days WHERE day = '2027-03-17'`;
      expect(await build()).toEqual({ tr: ['2027-03-03', '2027-03-31'] });
      const [first] = await stored();
      await sql`UPDATE tenable_days SET list = jsonb_set(list, '{tier}', '"hard"') WHERE day = '2027-03-03'`;
      forgetTop10Rests();
      expect(await build()).toEqual({});
      expect((await stored()).map((d) => d.day)).toEqual(['2027-03-31']);
      // Nobody saw it: its list waits again.
      expect(await sql`SELECT 1 FROM tenable_content_ledger WHERE topic_key = ${first!.topic}`).toHaveLength(0);
    });

    it('the Day Judge reads it before it is stored', async () => {
      for (const key of ['tr-1', 'tr-2', 'tr-3', 'tr-4', 'tr-5']) await wait(key, 'medium');
      await policy('days.tenable.judge', true);
      expect(await build()).toEqual({});
      const [job] = await sql<Array<{ input: { reading: string; game: string; market: string; items: Array<{ id: string }> } }>>`SELECT input FROM harness.jobs WHERE kind = 'day_judge' AND status = 'queued'`;
      expect(job!.input).toMatchObject({ game: 'tenable', market: 'tr' });
      expect((await sql`SELECT game FROM harness.day_readings`)[0]!.game).toBe(weekReadingOf('tenable', 'tr'));
      expect(job!.input.items.map((i) => i.id)).toEqual(['2027-03-03:0', '2027-03-17:0', '2027-03-31:0']);
      await sql`UPDATE harness.day_readings SET answer = ${sql.json(job!.input.items.map((i, n) => ({ id: i.id, verdict: n === 1 ? 'weak' : 'good', reasons: n === 1 ? ['nobody known'] : [], right: 50, doubt: '', why: '' })) as never)}`;
      await sql`UPDATE harness.jobs SET status = 'done'`;
      expect(await build()).toEqual({ tr: ['2027-03-03', '2027-03-31'] });
    });

    it('one of its four lists is taken out while the judge reads the others: too few are left, and none of them is stored', async () => {
      for (const key of ['tr-1', 'tr-2', 'tr-3', 'tr-4']) await wait(key, 'medium');
      await policy('days.tenable.judge', true);
      expect(await build()).toEqual({});
      const [job] = await sql<Array<{ input: { items: Array<{ id: string; text: string }> } }>>`SELECT input FROM harness.jobs WHERE kind = 'day_judge'`;
      const read = (await sql<Array<{ topic: string }>>`SELECT m->'row'->'content'->>'topicKey' AS topic FROM harness.day_readings r, jsonb_array_elements(r.made) m`).map((r) => r.topic);
      const spare = ['tr-1', 'tr-2', 'tr-3', 'tr-4'].find((k) => !read.includes(k))!;
      await sql`UPDATE harness.top_lists SET off_at = now() WHERE topic_key = ${spare}`;
      await sql`UPDATE harness.day_readings SET answer = ${sql.json(job!.input.items.map((i) => ({ id: i.id, verdict: 'good', reasons: [], right: 50, doubt: '', why: '' })) as never)}`;
      await sql`UPDATE harness.jobs SET status = 'done'`;
      expect(await build()).toEqual({});
      expect(await stored()).toEqual([]);
      expect((await sql`SELECT status, result->'stored' AS stored FROM harness.day_readings WHERE answer IS NOT NULL`)[0]).toEqual({ status: 'done', stored: [] });
    });

    it('the seed command of the world refuses a list that is on a country\'s day, also when the ledger has lost it', async () => {
      const { TENABLE_MATCHER_VERSION } = await import('../../src/modules/tenable/tenable.identify.js');
      for (const key of ['tr-1', 'tr-2', 'tr-3', 'tr-4']) await wait(key, 'medium');
      await build();
      const [theirs] = await sql<Array<{ content: object }>>`SELECT content FROM daily_country_days ORDER BY day LIMIT 1`;
      const own = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => undefined });
      const seed = (list: object) => seedDays(own as never, [{ day: '2027-02-27', number: 139, list: { ...list, matcher: TENABLE_MATCHER_VERSION } as never }], { dryRun: true, allowCorrection: false });
      try {
        await expect(seed(theirs!.content)).rejects.toThrow(/on a country's own day/);
        await expect(seed({ ...theirs!.content, id: 'another-id' })).rejects.toThrow(/on a country's own day/);
        await sql`DELETE FROM tenable_content_ledger WHERE day IS NULL`;
        await expect(seed(theirs!.content)).rejects.toThrow(/on a country's own day/);
        expect(await seed(asDay('zorq-own', ten('easy')))).toMatchObject({ fresh: 1 });
      } finally { await own.end(); }
    });

    it('nor one that stands in the place of such a list, at once or over another one, nor the same ten answers in another order under another name', async () => {
      const { TENABLE_MATCHER_VERSION } = await import('../../src/modules/tenable/tenable.identify.js');
      for (const key of ['tr-1', 'tr-2', 'tr-3', 'tr-4']) await wait(key, 'medium');
      await build();
      const [theirs] = await sql<Array<{ content: { id: string; slots: Array<{ eid: string; figure: object }> } }>>`SELECT content FROM daily_country_days ORDER BY day LIMIT 1`;
      const own = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => undefined });
      const seed = (...lists: object[]) => seedDays(own as never, lists.map((list, i) => ({ day: `2027-02-2${i + 6}`, number: 138 + i, list: { ...list, matcher: TENABLE_MATCHER_VERSION } as never })), { dryRun: true, allowCorrection: false });
      const { id, slots } = theirs!.content;
      try {
        await expect(seed({ ...asDay('newer', ten('easy')), supersedes: id })).rejects.toThrow(/on a country's own day; nothing written:\nnewer \(there as/);
        await sql`INSERT INTO tenable_content_ledger (side, list_id, topic_key, kind, eids, supersedes) VALUES ('day', 'between', 'between', 'player', ${sql.array(ten('easy').slots.map((s) => s.eid))}, ${id})`;
        await expect(seed({ ...asDay('newest', ten('easy')), supersedes: 'between' })).rejects.toThrow(/on a country's own day/);
        const figures = slots.map((s) => s.figure);
        const turned = { ...asDay('turned', ten('easy')), slots: [...slots].reverse().map((s, i) => ({ ...s, figure: figures[i] })) };
        await expect(seed(turned)).rejects.toThrow(/on a country's own day/);
        expect(await seed({ ...turned, slots: [{ ...ten('easy').slots[0]!, figure: figures[0] }, ...turned.slots.slice(1)] })).toMatchObject({ fresh: 1 });
      } finally { await own.end(); }
    });

    it('the seed command without the table of the countries\' days works as before there were any; when it is there and cannot be read it writes nothing', async () => {
      const { TENABLE_MATCHER_VERSION } = await import('../../src/modules/tenable/tenable.identify.js');
      const own = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => undefined });
      const seed = (key: string) => seedDays(own as never, [{ day: '2027-02-27', number: 139, list: { ...asDay(key, ten('easy')), matcher: TENABLE_MATCHER_VERSION } as never }], { dryRun: false, allowCorrection: false });
      try {
        await sql`ALTER TABLE daily_country_days RENAME TO daily_country_days_away`;
        try { expect(await seed('cold')).toMatchObject({ fresh: 1 }); } finally { await sql`ALTER TABLE daily_country_days_away RENAME TO daily_country_days`; }
        await sql`ALTER TABLE daily_country_days RENAME COLUMN content TO content_away`;
        try { await expect(seed('cold')).rejects.toThrow(/days of the countries cannot be read.*nothing was written/); } finally { await sql`ALTER TABLE daily_country_days RENAME COLUMN content_away TO content`; }
      } finally { await own.end(); }
    });

    it('began the evening before and got its lock after midnight: the day that has begun by the database\'s clock gets no list any more', async () => {
      for (const key of ['tr-1', 'tr-2', 'tr-3', 'tr-4', 'tr-5']) await wait(key, 'medium');
      const shift = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
      // The last Wednesday that has begun, and the one after it.
      const today = releaseDay(new Date());
      const wednesday = shift(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 4) % 7));
      await sql`DELETE FROM tenable_days`;
      for (const day of [wednesday, shift(wednesday, 7)]) await sql`INSERT INTO tenable_days (day, number, content_version, list) VALUES (${day}, 1, 1, ${sql.json(asDay(`world-${day}`, ten('medium')) as never)})`;
      const evening = new Date(`${wednesday}T02:59:30Z`);
      expect(releaseDay(evening)).toBe(shift(wednesday, -1));
      const own = postgres(process.env.DATABASE_URL!, { max: 2, onnotice: () => undefined });
      const hold = await own.reserve();
      try {
        await hold`BEGIN`;
        await hold`SELECT pg_advisory_xact_lock(hashtext('tenable-content'))`;
        const filling = buildCountryTop10('test', evening);
        await vi.waitFor(async () => expect((await own`SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE NOT l.granted AND a.datname = current_database()`).length).toBeGreaterThan(0), { timeout: 5_000 });
        await hold`COMMIT`;
        expect(await filling).toEqual({ tr: [shift(wednesday, 7)] });
      } finally { hold.release(); await own.end(); }
    });

    it('a list called wrong since: a coming day is made anew by itself, an opened one is taken out', async () => {
      for (const key of ['tr-1', 'tr-2', 'tr-3', 'tr-4', 'tr-5', 'tr-6']) await wait(key, 'medium');
      await build();
      const [first] = await stored();
      const today = releaseDay(new Date());
      const opened = asDay('tr-open', ten('medium'));
      await sql`INSERT INTO harness.top_lists (topic_key, family, about, list, off_at) VALUES ('tr-open', 'tr-open', '{league:tr1}', ${sql.json({ ...ten('medium'), slots: opened.slots } as never)}, now())`;
      await sql`INSERT INTO daily_country_days (game, market, day, number, content_version, content) VALUES ('tenable', 'tr', ${today}, 1, 77, ${sql.json(opened as never)})`;
      await sql`UPDATE harness.top_lists SET off_at = now() WHERE topic_key = ${first!.topic}`;
      const found = (await lookAtCountryDays(HELD_TOP10))!;
      expect([found.days, found.wrong.map((w) => w.day)]).toEqual([4, [today, first!.day]]);
      await policy('hurt.auto', false);
      expect(await correctCountryDays(HELD_TOP10, found)).toBe(0);
      expect(await stored()).toHaveLength(4);
      await policy('hurt.auto', true);
      expect(await correctCountryDays(HELD_TOP10, found)).toBe(2);
      expect((await sql`SELECT day::text AS day FROM daily_country_days WHERE out_at IS NOT NULL`).map((r) => r.day)).toEqual([today]);
      expect(await build()).toEqual({ tr: [first!.day] });
      expect((await stored()).find((d) => d.day === first!.day)!.topic).not.toBe(first!.topic);
    });
  });

  describe('playing them', () => {
    const TODAY = releaseDay(new Date());
    const day = (n: number) => new Date(Date.parse(`${TODAY}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
    const [world, worldBefore, own, ownBefore] = ['w', 'wb', 'tr', 'trb'].map((key) => asDay(key, ten('medium')));
    const nameOf = (id: string) => men.find((m) => m.id === id)!.name;
    const user = async (country: string | null) => { const id = randomUUID(); await sql`INSERT INTO users (id, nickname, country) VALUES (${id}, ${`Zorq ${id.slice(0, 6)}`}, ${country})`; return id; };
    const as = (id: string, country: string | null = null) => ({ 'x-test-user': id, ...(country && { 'x-test-country': country }) });
    const member = async (country: string) => as(await user(country), country);
    const guest = async (ip: string) => { const id = randomUUID(); await sql`INSERT INTO guest_sessions (id, token_hash) VALUES (${id}, ${id})`; return { 'x-guest-token': 'a'.repeat(64), 'x-test-guest': id, 'x-test-ip': ip }; };
    const start = (who: Record<string, string>, body: object = {}) => request(app).post('/t/start').set(who).send({ day: TODAY, locale: 'en', ...body });
    const move = (who: Record<string, string>, path: string, body: object) => request(app).post(`/t/${path}`).set(who).send(body);
    const get = (who: Record<string, string>, path: string, query: object = {}) => request(app).get(`/t/${path}`).set(who).query(query);
    async function playOut(who: Record<string, string>, list: typeof world, right: number) {
      let { body } = await start(who);
      for (const s of list!.slots.slice(0, right)) ({ body } = await move(who, 'answer', { runId: body.run.id, version: body.run.version, answer: nameOf(s.eid) }));
      if (!body.state.done) ({ body } = await move(who, 'pass', { runId: body.run.id, version: body.run.version }));
      return body;
    }
    beforeAll(async () => {
      await empty();
      await sql`INSERT INTO tenable_days (day, number, content_version, list) VALUES (${day(-1)}, 1, 100, ${sql.json(worldBefore as never)}), (${TODAY}, 2, 101, ${sql.json(world as never)})`;
      await sql`INSERT INTO daily_country_days (game, market, day, number, content_version, content) VALUES ('tenable', 'tr', ${day(-1)}, 1, 200, ${sql.json(ownBefore as never)}), ('tenable', 'tr', ${TODAY}, 2, 201, ${sql.json(own as never)})`;
    });
    beforeEach(async () => { await sql`DELETE FROM tenable_runs`; await sql`UPDATE daily_country_days SET out_at = NULL`; await switches(ON); forget(); });

    it('each their own list and table; the season cup counts the points as the owner said, and the finished day either way', async () => {
      const [ana, gia] = [await user('TR'), await user('GE')];
      expect(await playOut(as(ana, 'TR'), own!, 10)).toMatchObject({ country: 'tr', state: { done: true, score: 10, rank: 1 } });
      expect(await playOut(as(gia, 'GE'), world!, 4)).toMatchObject({ country: 'world', state: { done: true, score: 4, rank: 1 } });
      expect((await get(as(ana, 'TR'), 'leaderboard', { day: TODAY })).body).toMatchObject({ country: 'tr', players: 1, small: true });
      expect((await request(app).get('/local/me').set(await member('TR'))).body).toMatchObject({ country: 'tr', days: ['tenable'] });
      expect((await request(app).get('/local/me').set(await member('GE'))).body).not.toHaveProperty('days');
      const cup = async (word: string) => {
        await switches({ 'game.tenable.cup': word });
        const read = await sql.begin((tx) => readSeason(tx, { season: 3, from: new Date(Date.now() - 86_400_000), to: new Date(Date.now() + 86_400_000) }, randomUUID())) as Awaited<ReturnType<typeof readSeason>>;
        return new Map(read.scores.tenable!.map((s) => [s.userId, [s.value, s.days]]));
      };
      expect(await cup('counts')).toEqual(new Map([[ana, [10, 1]], [gia, [4, 1]]]));
      // In this database no season is running, so the word holds from now on.
      await sql`DELETE FROM harness.policies WHERE key LIKE 'local-content.game.tenable.cup.until'`;
      expect(await cup('apart')).toEqual(new Map([[ana, [0, 1]], [gia, [4, 1]]]));
    });

    it('without an account only the day that is over; nothing of the open list, by no name', async () => {
      const who = await guest('88.255.0.1');
      const secret = [...world!.slots, ...own!.slots].flatMap((s) => [s.eid, nameOf(s.eid)]);
      const heard: string[] = [];
      for (const country of [undefined, 'tr', 'world', 'ge']) {
        const more = country ? { country } : {};
        const answers = [await start(who, more), await get(who, 'review', { day: TODAY, ...more }), await get({}, 'review', { day: TODAY, ...more })];
        expect(answers.map((a) => a.status)).toEqual([403, 404, 404]);
        heard.push(...answers.map((a) => JSON.stringify(a.body)));
      }
      const { body } = await start(who, { day: day(-1) });
      expect(body.country).toBe('tr');
      const review = await get({}, 'review', { day: day(-1), country: 'tr' });
      expect([review.status, review.body.slots[0].name]).toEqual([200, nameOf(ownBefore!.slots[0]!.eid)]);
      expect((await get({}, 'review', { day: day(-1) })).body.slots[0].name).toBe(nameOf(worldBefore!.slots[0]!.eid));
      heard.push(JSON.stringify(body), JSON.stringify(review.body));
      expect(secret.filter((s) => heard.join('\n').includes(s))).toEqual([]);
    });

    it('taken out or switched off: who has begun plays on by the same list and finds the same table, who starts gets the world\'s', async () => {
      const ana = await member('TR');
      let { body } = await start(ana);
      ({ body } = await move(ana, 'answer', { runId: body.run.id, version: body.run.version, answer: nameOf(own!.slots[0]!.eid) }));
      await sql`UPDATE daily_country_days SET out_at = now() WHERE day = ${TODAY}`;
      expect((await start(await member('TR'))).body.country).toBe('world');
      await switches({ on: false }); forget();
      ({ body } = await move(ana, 'answer', { runId: body.run.id, version: body.run.version, answer: nameOf(own!.slots[1]!.eid) }));
      ({ body } = await move(ana, 'pass', { runId: body.run.id, version: body.run.version }));
      expect(body).toMatchObject({ country: 'tr', state: { done: true, score: 2 } });
      expect((await get(ana, 'leaderboard', { day: TODAY, country: 'tr' })).body).toMatchObject({ country: 'tr', me: { rank: 1 } });
      const late = await start(await member('TR'));
      expect(late.status).toBe(200); expect(late.body).not.toHaveProperty('country');
    });

    it('the world\'s list corrected by its seed command: only the world\'s runs lose their rank, and only they are counted as played', async () => {
      const { TENABLE_MATCHER_VERSION } = await import('../../src/modules/tenable/tenable.identify.js');
      const own_ = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => undefined });
      const number = Math.round((Date.parse(TODAY) - Date.parse('2026-10-16')) / 86_400_000) + 1;
      const correct = (key: string, allowCorrection: boolean) => seedDays(own_ as never, [{ day: TODAY, number, list: { ...asDay(key, ten('medium')), matcher: TENABLE_MATCHER_VERSION } as never }], { dryRun: false, allowCorrection });
      const [ana, gia] = [await member('TR'), await member('GE')];
      try {
        await playOut(ana, own!, 6);
        expect(await correct('zorq-fixed', false)).toMatchObject({ corrected: 1, unranked: 0 });
        forget();
        await start(gia); await move(gia, 'pass', { runId: (await start(gia)).body.run.id, version: 0 });
        await expect(correct('zorq-fixed-2', false)).rejects.toThrow(/already have runs/);
        expect(await correct('zorq-fixed-2', true)).toMatchObject({ corrected: 1, unranked: 1 });
        expect(await sql`SELECT market, ranked FROM tenable_runs ORDER BY market`).toEqual([{ market: '', ranked: false }, { market: 'tr', ranked: true }]);
        expect((await get(ana, 'leaderboard', { day: TODAY, country: 'tr' })).body).toMatchObject({ players: 1, me: { rank: 1, score: 6 } });
      } finally {
        await sql`UPDATE tenable_days SET list = ${sql.json(world as never)}, content_version = 101, number = 2, updated_at = clock_timestamp() WHERE day = ${TODAY}`;
        await sql`DELETE FROM tenable_content_ledger`; await own_.end(); forget();
      }
    });

    it('the world\'s list of today is another one by now, harder or easier: nobody new starts the country\'s, also where a server does not know it yet; who has begun goes on', async () => {
      const ana = await member('TR');
      const { body } = await start(ana);
      await sql`UPDATE tenable_days SET list = jsonb_set(list, '{tier}', '"hard"'), content_version = 102, updated_at = clock_timestamp() WHERE day = ${TODAY}`;
      try {
        // Nothing here has read it again yet.
        expect((await start(await member('TR'))).body.country).toBe('world');
        forget();
        expect((await start(await member('TR'))).body.country).toBe('world');
        expect((await request(app).get('/local/me').set(await member('TR'))).body).not.toHaveProperty('days');
        const more = await move(ana, 'answer', { runId: body.run.id, version: body.run.version, answer: nameOf(own!.slots[0]!.eid) });
        expect(more.body).toMatchObject({ country: 'tr', state: { score: 1, ranked: true } });
      } finally { await sql`UPDATE tenable_days SET list = ${sql.json(world as never)}, content_version = 101, updated_at = clock_timestamp() WHERE day = ${TODAY}`; forget(); }
    });

    it('the world\'s list was as hard as the country\'s only since a correction this server has not read: who starts gets the country\'s', async () => {
      const level = (tier: string, version: number) => sql`UPDATE tenable_days SET list = jsonb_set(list, '{tier}', ${sql.json(tier as never)}), content_version = ${version}, updated_at = clock_timestamp() WHERE day = ${TODAY}`;
      await level('hard', 102); forget();
      try {
        expect((await start(await member('TR'))).body.country).toBe('world');
        await level('medium', 103);
        expect((await start(await member('TR'))).body.country).toBe('tr');
      } finally { await sql`UPDATE tenable_days SET list = ${sql.json(world as never)}, content_version = 101, updated_at = clock_timestamp() WHERE day = ${TODAY}`; forget(); }
    });

    it('taken away while a start waits for the day: it gets the world\'s', async () => {
      const other = postgres(process.env.DATABASE_URL!, { max: 4, onnotice: () => undefined });
      const hold = await other.reserve();
      try {
        await hold`BEGIN`;
        await hold`SELECT 1 FROM daily_country_days WHERE game = 'tenable' AND day = ${TODAY} FOR UPDATE`;
        const late = Promise.resolve(start(await member('TR')));
        await vi.waitFor(async () => expect((await other`SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE NOT l.granted AND a.datname = current_database()`).length).toBeGreaterThan(0), { timeout: 5_000 });
        await other`DELETE FROM harness.policies WHERE key = 'local-content.game.tenable.cup'`;
        await hold`COMMIT`;
        expect((await late).body).toMatchObject({ country: 'world' });
      } finally { hold.release(); await other.end(); }
    });

    it('the word for the cup taken away: nobody starts a country\'s list, whatever this server remembers', async () => {
      await sql`DELETE FROM harness.policies WHERE key = 'local-content.game.tenable.cup'`;
      expect(countryDailySwitches.known().games.has('tenable')).toBe(true);
      expect((await start(await member('TR'))).body.country).toBe('world');
    });

    it('a report is about the country\'s list, and "Bad" by the team takes it out', async () => {
      const { gameReportsService } = await import('../../src/modules/game-reports/game-reports.service.js');
      const { handOver, refusedThere } = await import('../../src/modules/harness/harness.player-refusals.js');
      const { playerReports } = await import('../../src/modules/harness/harness.player-reports.js');
      const id = await user('TR');
      const { body } = await start(as(id, 'TR'));
      await move(as(id, 'TR'), 'answer', { runId: body.run.id, version: body.run.version, answer: nameOf(own!.slots[0]!.eid) });
      await sql`DELETE FROM game_reports`;
      expect(await gameReportsService.file({ game: 'tenable', place: 'daily', context: TODAY, kind: 'question_wrong', locale: 'en' } as never, { kind: 'member', userId: id }, 'web')).toBe(true);
      const [report] = await sql<Array<{ id: string; item_id: string }>>`SELECT id, item_id FROM game_reports`;
      expect(report!.item_id).toBe(`${TODAY}:tr:0`);
      const [g] = await sql<Array<{ id: string }>>`INSERT INTO content_gaps (game, mode, board_key, context_fp, norm, verdict) VALUES ('tenable', 'daily', 'tr', 'x', 'zorq own', 'miss') RETURNING id`;
      await sql`INSERT INTO content_gap_days (gap_id, day, count) VALUES (${g!.id}, (now() AT TIME ZONE 'Asia/Tbilisi')::date, 1)`;
      expect(await refusedThere(sql, report!.id)).toEqual(['zorq own']);
      // Passed on as a refused answer it names the list as its check knows it, not in words.
      await handOver(sql, report!.id, 'words:zorq', 'zorq own');
      expect((await playerReports.answers(10)).answers).toMatchObject([{ game: 'tenable', typed: 'zorq own', subject: own!.id, itemId: `${TODAY}:tr:0` }]);
      await sql`INSERT INTO harness.report_items (game, shelf, item_id, title, kinds, players, first_at, last_at, waiting_since) VALUES ('tenable', 'days', ${report!.item_id}, 'zorq', '{question_wrong}', 1, now(), now(), now())`;
      await playerReports.marked(['tenable'], 'days', report!.item_id, 'bad', 'Milo', [report!.id]);
      expect(await sql`SELECT 1 FROM daily_country_days WHERE day = ${TODAY} AND out_at IS NOT NULL`).toHaveLength(1);
      await sql`DELETE FROM harness.report_items`;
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
      await own`UPDATE tenable_runs SET market = 'tr' WHERE id = (SELECT id FROM tenable_runs LIMIT 1)`;
      await expect(run('rollbacks/20270102100600_top10_of_a_country_rollback.sql')).rejects.toThrow(/keep this column/);
      await own`DELETE FROM tenable_runs`;
      await run('rollbacks/20270102100600_top10_of_a_country_rollback.sql');
      await run('migrations/20270102100600_top10_of_a_country.sql'); await run('migrations/20270102100700_top10_of_a_country_validate.sql');
      expect((await own`SELECT convalidated AS v FROM pg_constraint WHERE conname = 'chk_tenable_runs_market'`)[0]!.v).toBe(true);
    } finally { await own.end(); }
  });
});
