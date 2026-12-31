import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { beginMorning, GAMES, idea, line, noIdeasToday, open, throwaway, wipe } from './desk-line.js';
import { ordinaryLine } from './local-line.js';

const TEST_DB = process.env.LOCAL_CAMPAIGNS_TEST_DATABASE_URL;
if (TEST_DB) process.env.DATABASE_URL = throwaway(TEST_DB);

const TATO = { id: '00000000-0000-4000-8000-00000000d001', name: 'Tarn Editor', isAdmin: false };
const OTHER = { id: '00000000-0000-4000-8000-00000000d002', name: 'Orvel Editor', isAdmin: false };
const KNOWS = [...GAMES, 'ideas:country'];
/** Days from today, in the days of the games (UTC). */
const on = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const campaign = (from = 4, days = 3, over: Record<string, unknown> = {}) => ({
  kind: 'campaign', country: 'ge', game: 'moneyDrop', starts: on(from), ends: on(from + days - 1), event: { what: 'Tarnwick plays Orvel', day: on(from + days - 1), past: false, url: 'https://orvel.example/calendar', also: 'https://tarnwick.example/games' },
  days: Array.from({ length: days }, (_, i) => ({ day: on(from + i), game: 'moneyDrop', count: 2, difficulty: 'mixed', topic: `Old derbies ${i + 1}` })), clubs: ['Tarnwick', 'Orvel'],
  title: { en: 'Derby week', ka: 'დერბის კვირა' }, why: { en: 'The derby is near.', ka: 'დერბი ახლოსაა.' }, examples: idea(1).examples, topic: 'Old derbies', ...over,
});

(TEST_DB ? describe : describe.skip)('campaigns, on Postgres', () => {
  let sql: typeof import('../../src/db/index.js').sql;
  let desk: typeof import('../../src/modules/harness/harness.local-desk.js').localDesk;
  let w: ReturnType<typeof line>;
  let maker: ReturnType<typeof ordinaryLine>;
  const set = (key: string, value: unknown) => sql`INSERT INTO harness.policies (key, value) VALUES (${key}, ${sql.json(value as never)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  const suggest = async (plan: unknown = campaign()) => (await sql<Array<{ id: string }>>`INSERT INTO harness.local_desk_ideas (status, day, country, prompt, plan, kind) VALUES ('new', current_date, 'ge', 'Old derbies', ${sql.json(plan as never)}, 'campaign') RETURNING id`)[0]!.id;
  const ordersOf = () => sql<Array<{ id: string; play_day: string; wanted: number; topic: string; state: string }>>`SELECT id, play_day::text AS play_day, wanted, topic, state FROM harness.local_desk_orders WHERE campaign_id IS NOT NULL ORDER BY play_day`;

  beforeAll(async () => {
    ({ sql } = await import('../../src/db/index.js'));
    ({ localDesk: desk } = await import('../../src/modules/harness/harness.local-desk.js'));
    w = line(sql); maker = ordinaryLine(sql);
    await sql`INSERT INTO daily_challenge_configs (challenge_type, is_active, settings) VALUES ('moneyDrop', true, '{"categoryIds": [], "questionCount": 5, "startingMoney": 1000, "secondsPerQuestion": 40}') ON CONFLICT (challenge_type) DO UPDATE SET is_active = true, settings = EXCLUDED.settings`;
  });
  beforeEach(async () => {
    await sql`DELETE FROM daily_home_items`;
    await wipe(sql); await open(sql); await noIdeasToday(sql);
    await set('local_desk.ideas.campaigns', true); await set('local_desk.per_night', 20); await set('local_desk.per_country_night', 5);
    for (const [k, v] of [['local-content.on', true], ['local-content.market.ge.on', true], ['local-content.places.money-drop', 1], ['local_desk.gate.ge', 'spot_check'], ['classic.release_status', 'published']] as const) await set(k, v);
  });
  afterAll(async () => (await import('../../src/db/index.js')).disconnectDb());

  it('a yes makes one order a day, seen as one campaign with its progress; a second yes finds the same', async () => {
    const id = await suggest();
    expect((await desk.read(TATO)).ideas).toMatchObject([{ id, kind: 'campaign', starts: on(4), ends: on(6) }]);
    const [one, two] = await Promise.all([desk.confirmIdea(id, { note: 'no penalties' }, TATO), desk.confirmIdea(id, {}, OTHER)]);
    expect(one.campaign!.id).toBe(two.campaign!.id);
    expect(one.order).toBeNull();
    const orders = await ordersOf();
    expect(orders.map((o) => [o.play_day, o.wanted, o.topic, o.state])).toEqual([[on(4), 2, 'Old derbies 1', 'line'], [on(5), 2, 'Old derbies 2', 'line'], [on(6), 2, 'Old derbies 3', 'line']]);
    await maker.all(orders[0]!.id, 'zorp');
    const page = await desk.read(TATO);
    // Not once more among the single orders, and no open idea any more.
    expect([page.orders, page.ideas]).toEqual([[], []]);
    expect(page.campaigns).toMatchObject([{ country: 'ge', title: { en: 'Derby week' }, stopped: false, days: [{ day: on(4), wanted: 2, ready: 2, stage: 'done' }, { day: on(5), ready: 0, stage: 'waiting' }, { ready: 0 }] }]);
    // Six of the night, and none of the five a country has for single orders.
    expect(page.nightlyCap).toMatchObject({ usedTotal: 6, usedByGameCountry: { 'moneyDrop:ge': 0 } });
    expect((await desk.read(OTHER)).campaigns.map((c) => c.canStop)).toContain(two.campaign!.canStop && page.campaigns[0]!.canStop ? true : !page.campaigns[0]!.canStop);
  });

  it('one that is not proven is neither shown nor taken', async () => {
    const plan = campaign(); plan.event.also = 'https://news.orvel.example/b';
    const id = await suggest(plan);
    expect((await desk.read(TATO)).ideas).toEqual([]);
    await expect(desk.confirmIdea(id, {}, TATO)).rejects.toThrow(/cannot be used/);
  });

  it('none is made when the night has no room for all of it, when it would begin too soon, or when campaigns are off', async () => {
    await set('local_desk.per_night', 5);
    const id = await suggest();
    await expect(desk.confirmIdea(id, {}, TATO)).rejects.toThrow(/At most 5/);
    await set('local_desk.per_night', 20);
    await expect(desk.confirmIdea(await suggest(campaign(0)), {}, TATO)).rejects.toThrow(/too soon/);
    await set('local_desk.ideas.campaigns', false);
    await expect(desk.confirmIdea(id, {}, TATO)).rejects.toThrow(/switched off/);
    expect((await desk.read(TATO)).ideas).toEqual([]);
    expect(await ordersOf()).toHaveLength(0);
    expect(await sql`SELECT 1 FROM harness.local_campaigns`).toHaveLength(0);
    expect((await sql`SELECT status FROM harness.local_desk_ideas WHERE id = ${id}`)[0]!.status).toBe('new');
  });

  const player = async () => {
    const id = randomUUID();
    await sql`INSERT INTO users (id, email, nickname, role, country) VALUES (${id}, ${`${id}@example.invalid`}, ${id.slice(0, 12)}, 'user', 'GE')`;
    return id;
  };
  const drawn = async () => (await sql<Array<{ id: string }>>`SELECT id FROM harness.local_draw(${await player()}, 'moneyDrop')`).map((r) => r.id);
  const openOn = async (day: string | null) => (await sql<Array<{ soft: string[]; due: string[] }>>`SELECT soft, due FROM harness.local_open_now('ge', coalesce(${day}::date, (now() AT TIME ZONE 'UTC')::date)) WHERE game = 'moneyDrop'`)[0]!;
  /** A campaign of three days, all of it made, and one question of no day. */
  const made = async () => {
    const { campaign: k } = await desk.confirmIdea(await suggest(), {}, TATO);
    const days: string[][] = [];
    const bank = async () => new Set((await sql<Array<{ id: string }>>`SELECT id FROM questions WHERE visibility = 'local'`).map((r) => r.id));
    for (const [i, o] of (await ordersOf()).entries()) { const had = await bank(); await maker.all(o.id, `day${i}`); days.push([...await bank()].filter((id) => !had.has(id)).sort()); }
    const plain = await desk.createOrder({ game: 'moneyDrop', market: 'ge', count: 1, difficulty: 'easy', topic: 'Cups', note: '', requestKey: randomUUID() }, TATO);
    const had = await bank(); await maker.all(plain.id, 'plain');
    const [free] = [...await bank()].filter((id) => !had.has(id));
    expect(days.map((d) => d.length)).toEqual([2, 2, 2]);
    return { id: k!.id, days, free: free! };
  };
  /** As if it were so many days later. */
  const later = (n: number) => sql`UPDATE harness.local_desk_orders SET play_day = play_day - ${n}::integer WHERE play_day IS NOT NULL`;

  it('a question is never dealt before its day, comes first on it, and is one like any other after it', async () => {
    const { days, free } = await made();
    expect(await drawn()).toEqual([free]);
    expect(await openOn(null)).toEqual({ soft: [free], due: [] });
    // Asked the day before, for a set that is chosen then.
    const next = await openOn(on(4));
    expect([[...next.soft].sort(), [...next.due].sort()]).toEqual([[...days[0]!, free].sort(), days[0]]);
    await later(4);
    for (let i = 0; i < 5; i += 1) { const got = await drawn(); expect(got.slice(0, 2).sort()).toEqual(days[0]); expect(got[2]).toBe(free); expect(got).toHaveLength(3); }
    expect([...(await openOn(null)).due].sort()).toEqual(days[0]);
    await later(1);
    const second = await drawn();
    expect(second.slice(0, 2).sort()).toEqual(days[1]);
    expect(second.slice(2).sort()).toEqual([...days[0]!, free].sort());
    await later(5);
    expect((await drawn()).sort()).toEqual([...days.flat(), free].sort());
    expect((await openOn(null)).due).toEqual([]);
  });

  it('the server from before asks for a country alone and gets today', async () => {
    const { free } = await made();
    expect(await sql`SELECT * FROM harness.local_open_now('ge')`).toMatchObject([{ game: 'moneyDrop', places: 1, soft: [free], hard: [], due: [] }]);
  });

  it('the way back refuses while a question waits for a day to come, and changes nothing; stopped or begun, it goes', async () => {
    const { id } = await made();
    const back = await readFile(new URL('../../supabase/rollbacks/20261231390900_local_campaigns_rollback.sql', import.meta.url), 'utf8');
    const again = await readFile(new URL('../../supabase/migrations/20261231390900_local_campaigns.sql', import.meta.url), 'utf8');
    const db = postgres(TEST_DB!, { max: 1, onnotice: () => undefined });
    try {
      await expect(db.unsafe(back)).rejects.toThrow(new RegExp(`still to come, the last on ${on(6)}`));
      await db.unsafe('ROLLBACK');
      expect(await openOn(on(4))).toMatchObject({ due: expect.any(Array) });
      await desk.stopCampaign(id, TATO);
      await db.unsafe(back);
      await db.begin((tx) => tx.unsafe(again));
      await wipe(sql); await noIdeasToday(sql); await set('local_desk.ideas.campaigns', true);
      await desk.confirmIdea(await suggest(), {}, TATO);
      await later(6);
      await db.unsafe(back);
      await db.begin((tx) => tx.unsafe(again));
    } finally { await db.end(); }
  });

  describe('at the edges of a day', () => {
    afterEach(() => { vi.useRealTimers(); });
    const at = (iso: string) => vi.useFakeTimers({ toFake: ['Date'], now: new Date(iso) });

    it('it can be stopped as long as its last day is played, until 04:00 in Georgia', async () => {
      const { campaign: k } = await desk.confirmIdea(await suggest(), {}, TATO);
      const canStop = async () => (await desk.read(TATO)).campaigns.find((c) => c.id === k!.id)!.canStop;
      at(`${on(0)}T12:00:00Z`);
      const last = on(6);
      vi.setSystemTime(new Date(`${last}T23:59:00Z`));
      expect(await canStop()).toBe(true);
      vi.setSystemTime(new Date(Date.parse(`${last}T23:59:00Z`) + 120_000));
      expect(await canStop()).toBe(false);
    });

    it('one yes counts for one night, however late it is pressed', async () => {
      // Midnight in Georgia passes while its orders are written: every look at the clock is ten seconds later.
      const id = await suggest();
      const midnight = Date.parse(`${on(1)}T20:00:00Z`);
      let now = midnight - 15_000;
      const real = Date;
      const spy = vi.spyOn(globalThis, 'Date').mockImplementation(((...args: unknown[]) => (args.length ? new real(...(args as [number])) : new real((now += 10_000)))) as never);
      Object.assign(globalThis.Date, { now: () => now, parse: real.parse, UTC: real.UTC });
      try { await desk.confirmIdea(id, {}, TATO); } finally { spy.mockRestore(); }
      expect(await sql`SELECT DISTINCT night_day FROM harness.local_desk_orders`).toHaveLength(1);
    });
  });

  it('every campaign that runs or is to come is shown before those that are over, however many there are', async () => {
    const add = (n: number, from: number, stopped: boolean) => sql`INSERT INTO harness.local_campaigns (idea_id, country, title, event, starts, ends, editor_id, editor_name, stopped_at)
      SELECT gen_random_uuid(), 'ge', ${sql.json({ en: 'Week', ka: 'კვირა' })}, ${sql.json({ what: 'x', day: on(0), url: 'https://orvel.example' })}, ${on(from)}::date, ${on(from + 2)}::date, ${TATO.id}, 'x', ${stopped ? sql`now()` : null} FROM generate_series(1, ${n})`;
    await add(15, -5, false); await add(15, 1, true); await add(12, -1, false); await add(13, 3, false);
    const shown = (await desk.read(TATO)).campaigns;
    expect(shown.map((c) => c.canStop)).toEqual([...Array(25).fill(true), ...Array(10).fill(false)]);
  });

  it('stopped as one: what is not written is not made, what is there comes on any day; only by whom it is or an admin', async () => {
    const { id, days, free } = await made();
    await expect(desk.stopCampaign(id, OTHER)).rejects.toThrow(/your own/);
    const stopped = await desk.stopCampaign(id, TATO);
    expect(stopped.campaign).toMatchObject({ stopped: true, canStop: false });
    expect((await drawn()).sort()).toEqual([...days.flat(), free].sort());
    expect((await desk.stopCampaign(id, TATO)).campaign.stopped).toBe(true);

    await wipe(sql); await noIdeasToday(sql);
    const { campaign: k } = await desk.confirmIdea(await suggest(), {}, TATO);
    const [first] = await ordersOf();
    await maker.all(first!.id, 'again');
    const { campaign: now } = await desk.stopCampaign(k!.id, { ...OTHER, isAdmin: true });
    expect(now.days.map((d) => d.stage)).toEqual(['done', 'cancelled', 'cancelled']);
    expect((await sql`SELECT DISTINCT status FROM harness.briefs WHERE order_id IN (SELECT id FROM harness.local_desk_orders WHERE campaign_id = ${k!.id}) AND order_id <> ${first!.id}`)).toEqual([{ status: 'cancelled' }]);
  });

  describe('from the morning', () => {
    const bring = async (ideas: unknown[], big: unknown[] = []) => { await sql`DELETE FROM harness.local_desk_jobs`; await beginMorning(sql, 'country', ['ge']); const job = (await w.claim(KNOWS))!; await w.run(job); return w.done(job, { ideas, big_days: big }); };
    const states = async () => (await sql<Array<{ kind: string; status: string }>>`SELECT kind, status FROM harness.local_desk_ideas ORDER BY created_at, kind, place`).map((i) => `${i.kind} ${i.status}`);

    it('an open campaign outlives the next mornings, until it is too late to make it', async () => {
      expect(await bring([campaign(), idea(1)])).toBe('ok');
      expect(await bring([idea(2)])).toBe('ok');
      expect(await states()).toEqual(['campaign new', 'questions expired', 'questions new']);
      await sql`UPDATE harness.local_desk_ideas SET created_at = now() - interval '5 days'`;
      await w.claim(KNOWS);
      expect(await states()).toEqual(['campaign new', 'questions expired', 'questions expired']);
      await sql`UPDATE harness.local_desk_ideas SET plan = plan || ${sql.json({ starts: on(-1) })}`;
      await w.claim(KNOWS);
      expect((await states())[0]).toBe('campaign expired');
    });

    it('switched off, none is taken', async () => {
      await set('local_desk.ideas.campaigns', false);
      expect(await bring([campaign(), idea(1)])).toBe('ok');
      expect(await states()).toEqual(['questions new']);
      await expect(bring([campaign()])).rejects.toThrow(/1 to 3 ideas/);
    });

    it('of a worker from before, whose match has one page: left out without a word, the other ideas come', async () => {
      for (const event of [{ past: undefined }, { past: undefined, also: undefined }, { also: undefined }]) {
        await sql`DELETE FROM harness.local_desk_ideas`;
        const old = campaign(); Object.assign(old.event, event);
        expect(await bring([JSON.parse(JSON.stringify(old)), idea(1)])).toBe('ok');
        expect(await states()).toEqual(['questions new']);
      }
      expect(await bring([campaign(4, 3, { event: { what: 'Tarnwick won the cup', day: on(6), past: true, url: 'https://orvel.example/a' } }), idea(1)])).toBe('ok');
      expect((await states()).filter((s) => s === 'campaign new')).toHaveLength(1);
    });

    it('a big day brings its country every morning until somebody suggested a campaign for it', async () => {
      await set('local-content.countries', ['uk', 'es', 'ge']); await set('local_desk.ideas.every_day', ['ge']);
      const turn = async (day: string) => (await sql<Array<{ c: string[] }>>`SELECT harness.local_idea_countries(${day}::date) AS c`)[0]!.c;
      const [today, next] = [await turn('2027-01-02'), await turn('2027-01-03')];
      expect([...today, ...next].sort()).toEqual(['es', 'ge', 'ge', 'uk']);
      const missing = today.includes('es') ? 'uk' : 'es';
      const big = (day: string) => sql`INSERT INTO harness.local_big_days (country, day, what, url) VALUES (${missing}, ${day}, 'Tarnwick plays Orvel', 'https://orvel.example')`;
      await big('2027-01-04'); await big('2027-01-17');
      expect(await turn('2027-01-02')).not.toContain(missing);
      await big('2027-01-10');
      expect(await turn('2027-01-02')).toContain(missing);
      await sql`INSERT INTO harness.local_desk_ideas (status, day, country, prompt, plan, kind) VALUES ('declined', current_date, ${missing}, 'Old derbies', ${sql.json({ ...campaign(), event: { what: 'x', day: '2027-01-10', url: 'https://orvel.example' } } as never)}, 'campaign')`;
      expect(await turn('2027-01-02')).not.toContain(missing);
      expect(await bring([idea(1)], [{ day: '2027-02-01', what: 'A cup final', url: 'https://orvel.example' }, { day: '2027-02-01', what: 'Again', url: 'https://orvel.example' }])).toBe('ok');
      expect(await sql`SELECT count(*)::int AS n FROM harness.local_big_days WHERE country = 'ge'`).toEqual([{ n: 1 }]);
    });
  });
});
