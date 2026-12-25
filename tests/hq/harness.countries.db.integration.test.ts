import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/** Opt-in, real PostgreSQL with all migrations applied: AGENT_WORK_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_hqagents */
const db = await vi.hoisted(async () => {
  const { default: connect } = await import('postgres');
  return { sql: connect(process.env.AGENT_WORK_TEST_DATABASE_URL ?? 'postgresql://localhost:1/unused', { max: 3 }) };
});
const { member, catalog } = vi.hoisted(() => ({ member: vi.fn(), catalog: { value: { categories: [] as Array<{ id: string; name: Record<string, string>; questions: number }>, merged: null } } }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; }, withStatementTimeout: (fn: (tx: unknown) => Promise<unknown>) => db.sql.begin(fn as never) }));
vi.mock('../../src/modules/hq/index.js', () => ({ hqService: { actingMember: member } }));
vi.mock('../../src/modules/room/games/zone-match/zone-match.categories.js', () => ({ zoneCategoryCatalog: { get: async () => catalog.value } }));
const url = process.env.AGENT_WORK_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436|55439)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
const { countries } = await import('../../src/modules/harness/harness.countries.js');
const { countryOrders } = await import('../../src/modules/harness/harness.country-orders.js');
const { invalidateMarketsCache, marketMixService } = await import('../../src/modules/markets/index.js');
const { invalidateCategoryCache } = await import('../../src/modules/lobbies/lobbies.service.js');
const { freeKicksRepo } = await import('../../src/modules/free-kicks/free-kicks.repo.js');

const [LEAGUE, CUP, NEXT, FAR] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const CATEGORIES = [LEAGUE, CUP, NEXT, FAR];
const [ANN, MARTIAN] = [randomUUID(), randomUUID()];
const USER = 'person';
const ago = (days: number) => new Date(Date.now() + 4 * 3_600_000 - days * 86_400_000).toISOString().slice(0, 10);

describe.skipIf(!url)('HQ countries, from the database', () => {
  const clean = async () => {
    await db.sql`DELETE FROM market_mix WHERE market IN ('moon', 'mars', 'other')`;
    await db.sql`DELETE FROM harness.jobs WHERE brief_id IN (SELECT id FROM harness.briefs WHERE market IN ('moon', 'mars'))`;
    await db.sql`DELETE FROM harness.items WHERE brief_id IN (SELECT id FROM harness.briefs WHERE market IN ('moon', 'mars'))`;
    await db.sql`DELETE FROM harness.briefs WHERE market IN ('moon', 'mars')`;
    await db.sql`DELETE FROM harness.events WHERE type = 'steering'`;
    await db.sql`UPDATE harness.policies SET value = '[]' WHERE key = 'classic.kick_off.next'`;
  };
  const wipe = async () => {
    await clean();
    for (const table of ['country_plays', 'country_plays_days', 'country_people']) await db.sql`DELETE FROM ${db.sql(`harness.${table}`)}`;
    await db.sql`DELETE FROM questions WHERE category_id = ANY(${CATEGORIES}::uuid[])`;
    await db.sql`DELETE FROM categories WHERE id = ANY(${CATEGORIES}::uuid[])`;
    await db.sql`DELETE FROM users WHERE id IN (${ANN}, ${MARTIAN})`;
    await db.sql`DELETE FROM markets WHERE code IN ('moon', 'mars')`;
    await db.sql`DELETE FROM harness.contracts WHERE mode = 'classic' AND body = '{"moon":true}'`;
    await db.sql`DELETE FROM harness.agents WHERE primary_account = 'moon-orders'`;
    await db.sql`DELETE FROM harness.accounts WHERE id = 'moon-orders'`;
  };
  const notes = async () => (await db.sql<Array<{ message: string }>>`SELECT message FROM harness.events WHERE type = 'steering' ORDER BY id`).map((r) => r.message);

  beforeAll(async () => {
    await wipe();
    invalidateMarketsCache();
    invalidateCategoryCache();
    await db.sql`INSERT INTO markets (code, name, countries) VALUES ('moon', 'Moonland', '{AQ}'), ('mars', 'Marsland', '{AX}')`;
    await db.sql`INSERT INTO categories (id, slug, name, market, market_only) VALUES (${LEAGUE}, 'moon-league', '{"en":"Moon League"}', 'moon', false), (${CUP}, 'moon-cup', '{"en":"Moon Cup"}', NULL, false),
      (${NEXT}, 'krill-clubs', '{"en":"Krill Clubs"}', 'moon', false), (${FAR}, 'mars-clubs', '{"en":"Mars Clubs"}', 'mars', true)`;
    for (const [category, n] of [[LEAGUE, 12], [CUP, 20], [NEXT, 15], [FAR, 40]] as const) {
      const rows = await db.sql<Array<{ id: string }>>`INSERT INTO questions (category_id, type, difficulty, prompt, status, ranked_eligible, visibility)
        SELECT ${category}::uuid, 'mcq_single', 'easy', jsonb_build_object('en', 'Which moon is number ' || i || '?'), 'published', true, 'public' FROM generate_series(1, ${n}::int) i RETURNING id`;
      await db.sql`INSERT INTO question_payloads (question_id, payload) SELECT id, '{"type":"mcq_single","options":[]}' FROM unnest(${rows.map((r) => r.id)}::uuid[]) id ON CONFLICT DO NOTHING`;
    }
    catalog.value.categories = [{ id: LEAGUE, name: { en: 'Moon League' }, questions: 12 }, { id: CUP, name: { en: 'Moon Cup' }, questions: 20 }, ...Array.from({ length: 28 }, (_, i) => ({ id: `other-${i}`, name: { en: `Zorb ${i}` }, questions: 30 }))];
    await db.sql`INSERT INTO users (id, nickname, country) VALUES (${ANN}, 'Zorb Ann Two', 'AQ'), (${MARTIAN}, 'Zorb Mars', 'AX')`;
    await db.sql`INSERT INTO harness.contracts (mode, version, body, active) SELECT 'classic', 1, '{"moon":true}', true WHERE NOT EXISTS (SELECT 1 FROM harness.contracts WHERE mode = 'classic' AND active)`;
    await db.sql`INSERT INTO harness.accounts (id, provider, label, secret_ref) VALUES ('moon-orders', 'codex', 'Moon', 'MOON_ORDERS') ON CONFLICT DO NOTHING`;
    await db.sql`INSERT INTO harness.agents (slug, name, team, provider, model, primary_account) VALUES ('content-planner', 'Content Planner', 'making', 'codex', 'gpt-9-sol', 'moon-orders') ON CONFLICT DO NOTHING`;
    await db.sql`INSERT INTO harness.country_plays_days (day, counted_at) VALUES (${ago(1)}, now()), (${ago(2)}, now()), (${ago(20)}, now())`;
    await db.sql`INSERT INTO harness.country_people (who, game, market, last_day) VALUES (1, '', 'moon', ${ago(1)}), (2, '', 'moon', ${ago(2)}), (3, '', 'moon', ${ago(20)}), (4, '', 'mars', ${ago(1)}),
      (1, 'zone-match', 'moon', ${ago(1)}), (2, 'zone-match', 'moon', ${ago(2)}), (3, 'auction', 'moon', ${ago(20)}), (4, 'auction', 'mars', ${ago(1)}), (2, 'quiz', 'moon', ${ago(2)})`;
    await db.sql`INSERT INTO harness.country_plays (day, market, game, key, people, plays, offered, picked, banned, answered, correct) VALUES
      (${ago(1)}, 'moon', 'zone-match', '', 1, 3, 0, 0, 0, 0, 0), (${ago(2)}, 'moon', 'zone-match', '', 2, 3, 0, 0, 0, 0, 0), (${ago(2)}, 'moon', 'ranked', '', 1, 1, 0, 0, 0, 0, 0), (${ago(2)}, 'moon', 'party-quiz', '', 1, 1, 0, 0, 0, 0, 0),
      (${ago(20)}, 'moon', 'auction', '', 1, 2, 0, 0, 0, 0, 0), (${ago(1)}, 'mars', 'auction', '', 1, 10, 0, 0, 0, 0, 0),
      (${ago(1)}, 'moon', 'zone-match', ${LEAGUE}, 1, 2, 3, 2, 0, 9, 6), (${ago(2)}, 'moon', 'zone-match', ${LEAGUE}, 2, 2, 3, 1, 1, 6, 3), (${ago(2)}, 'moon', 'zone-match', ${CUP}, 1, 1, 4, 0, 2, 3, 1), (${ago(1)}, 'mars', 'zone-match', ${CUP}, 1, 5, 5, 5, 0, 15, 10),
      (${ago(20)}, 'moon', 'auction', 'moon-pack', 1, 2, 0, 2, 0, 0, 0)`;
  });
  beforeEach(async () => {
    await clean();
    countries.clearCache();
    marketMixService.forget();
    member.mockResolvedValue({ kind: 'human', status: 'active', name: 'Tato' });
  });
  afterAll(async () => { await wipe(); await db.sql.end(); });

  it('lists the countries by the people who played, each person once', async () => {
    const list = await countries.list(28);
    expect(list).toMatchObject({ from: ago(28), to: ago(1), counted: 3, days: 28 });
    expect(list.countries.slice(0, 2)).toEqual([
      { code: 'moon', name: 'Moonland', countries: ['AQ'], people: 3, share: 0.75, changed: 0, orders: 0 },
      { code: 'mars', name: 'Marsland', countries: ['AX'], people: 1, share: 0.25, changed: 0, orders: 0 },
    ]);
    expect(list.countries.at(-1)).toMatchObject({ code: 'other', name: 'Everywhere else' });
    expect((await countries.list(7)).countries[0]).toMatchObject({ code: 'moon', people: 2, share: 2 / 3 });
  });

  it('shows what one country plays, next to everybody', async () => {
    const view = await countries.view('moon', 28);
    expect(view).toMatchObject({ code: 'moon', name: 'Moonland', people: 3, counted: 3 });
    expect(view.games.map((g) => [g.key, g.people, g.plays, g.share, g.everyone, g.steer, g.why])).toEqual([
      ['zone-match', 2, 6, 0.6, 0.3, 'category', ''], ['quiz', 1, 2, 0.2, 0.1, 'category', ''], ['auction', 1, 2, 0.2, 0.6, null, 'Auction waits for a decision'],
      ['daily-challenges', 0, 0, 0, 0, 'category', ''], ['free-kicks', 0, 0, 0, 0, 'category', ''],
    ].sort((a, b) => (b[2] as number) - (a[2] as number) || (b[4] as number) - (a[4] as number)).map((r) => expect.arrayContaining(r)));
    expect(view.own).toEqual([{ id: NEXT, name: 'Krill Clubs', questions: 15, inKickOff: false }, { id: LEAGUE, name: 'Moon League', questions: 12, inKickOff: true }]);
    await expect(countries.view('venus', 28)).rejects.toMatchObject({ statusCode: 404 });
    await expect(countries.game('moon', 'chess', 28)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('shows the categories of a game, and a level changes the chance at once', async () => {
    const before = await countries.game('moon', 'zone-match', 28);
    expect(before).toMatchObject({ key: 'zone-match', steer: 'category', offered: 14 });
    expect(before.rows.slice(0, 2)).toEqual([
      { key: LEAGUE, name: 'Moon League', home: 'moon', questions: 12, level: 'normal', by: null, setAt: null, chance: expect.closeTo(14 / 30, 5), offered: 6, picked: 3, banned: 1, answered: 15, correct: 9, plays: 4, people: 2,
        everyone: { offered: 6, picked: 3, banned: 1, answered: 15, correct: 9, plays: 4 }, worldCup: null },
      expect.objectContaining({ key: CUP, plays: 1, everyone: { offered: 9, picked: 5, banned: 2, answered: 18, correct: 11, plays: 6 } }),
    ]);
    const after = await countries.setLevels('moon', 'zone-match', { keys: [LEAGUE], level: 'most' }, 28, USER);
    expect(after.rows[0]).toMatchObject({ key: LEAGUE, level: 'most', by: 'Tato', setAt: expect.any(String) });
    expect(after.rows[0]!.chance).toBeGreaterThan(0.95);
    expect((await countries.game('mars', 'zone-match', 28)).rows.find((r) => r.key === LEAGUE)).toMatchObject({ level: 'normal' });
    expect([(await countries.list(28)).countries[0]!.changed, (await countries.view('moon', 28)).games[0]!.changed]).toEqual([1, 1]);
    expect(await notes()).toEqual(['Tato set Kick Off for Moonland: Moon League much more often']);
    if (process.env.COUNTRIES_SAMPLE) writeFileSync(process.env.COUNTRIES_SAMPLE, JSON.stringify({ list: await countries.list(28), view: await countries.view('moon', 28), game: { ...after, rows: after.rows.slice(0, 2) } }));
  });

  it('keeps one set of levels for the three old quiz games, and one per other game', async () => {
    const free = await countries.setLevels('moon', 'free-kicks', { keys: [CUP, LEAGUE], level: 'more' }, 28, USER);
    // Not the category that is only for players of another country.
    expect(free.rows.map((r) => [r.name, r.level, r.questions, r.chance])).toEqual(expect.arrayContaining([['Moon Cup', 'more', 20, null], ['Moon League', 'more', 12, null], ['Krill Clubs', 'normal', 15, null]]));
    expect(free.rows.some((r) => r.key === FAR)).toBe(false);
    expect((await countries.setLevels('moon', 'party-quiz', { keys: [CUP], level: 'less' }, 28, USER)).key).toBe('quiz');
    expect((await countries.game('moon', 'ranked', 28)).rows.find((r) => r.key === CUP)).toMatchObject({ level: 'less' });
    expect(await db.sql`SELECT game, count(*)::int AS n FROM market_mix WHERE market = 'moon' GROUP BY 1 ORDER BY 1`).toEqual([{ game: 'free_kicks', n: 2 }, { game: 'quiz', n: 1 }]);
    expect(await notes()).toEqual(['Tato set Free Kicks for Moonland: 2 categories more often', 'Tato set the old Kickoff, Friendly and Party Quiz for Moonland: Moon Cup less often']);
  });

  it('refuses what cannot be steered, a category the game does not have, and an agent', async () => {
    await expect(countries.setLevels('moon', 'auction', { keys: [CUP], level: 'more' }, 28, USER)).rejects.toMatchObject({ statusCode: 422, message: 'Auction waits for a decision' });
    await expect(countries.setLevels('moon', 'free-kicks', { keys: [randomUUID()], level: 'more' }, 28, USER)).rejects.toMatchObject({ message: 'This game does not have that category' });
    member.mockResolvedValue({ kind: 'agent', status: 'active', name: 'Bot' });
    await expect(countries.setLevels('moon', 'free-kicks', { keys: [CUP], level: 'more' }, 28, USER)).rejects.toThrow(/active team members/);
    await expect(countryOrders.create('moon', { about: 'The moon league', game: 'quiz', difficulty: 'mixed', count: 5 }, USER)).rejects.toThrow(/active team members/);
    expect((await countries.game('moon', 'auction', 28)).rows).toEqual([expect.objectContaining({ key: 'moon-pack', name: 'Moon pack', plays: 2, level: 'normal', chance: null })]);
  });

  it('orders questions as briefs the agents already understand, follows them, and cancels what is left', async () => {
    const order = await countryOrders.create('moon', { about: 'The first moon league', game: 'kick-off', difficulty: 'mixed', count: 30 }, USER);
    expect(order).toMatchObject({ about: 'The first moon league', category: 'Moon League', game: 'kick-off', wanted: 30, made: 0, live: 0, out: 0, status: 'planned', by: 'Tato' });
    const briefs = await db.sql<Array<{ id: string; difficulty: string; count: number; topic: string; jobs: number }>>`
      SELECT id, difficulty, count, topic, (SELECT count(*)::int FROM harness.jobs j WHERE j.brief_id = b.id AND kind = 'plan' AND status = 'queued') AS jobs FROM harness.briefs b WHERE order_id = ${order.id} ORDER BY difficulty`;
    expect(briefs.map((b) => [b.difficulty, b.count, b.topic, b.jobs])).toEqual([['easy', 12, 'For players in Moonland: The first moon league', 1], ['hard', 6, 'For players in Moonland: The first moon league', 1], ['medium', 12, 'For players in Moonland: The first moon league', 1]]);
    await db.sql`INSERT INTO harness.contracts (mode, version, body) VALUES ('classic', 1, '{"moon":true}') ON CONFLICT DO NOTHING`;
    for (const stage of ['live', 'live', 'rejected', 'verified']) await db.sql`INSERT INTO harness.items (mode, contract_version, brief_id, difficulty, stage, payload) SELECT mode, contract_version, id, difficulty, ${stage}, '{}' FROM harness.briefs WHERE id = ${briefs[0]!.id}`;
    expect((await countries.view('moon', 28)).orders).toEqual([{ ...order, made: 4, live: 2, out: 1, status: 'writing' }]);
    expect((await countries.list(28)).countries[0]!.orders).toBe(1);
    await expect(countryOrders.cancel('mars', order.id, USER)).rejects.toMatchObject({ statusCode: 404 });
    expect(await countryOrders.cancel('moon', order.id, USER)).toMatchObject({ status: 'cancelled', made: 4 });
    expect(await db.sql`SELECT DISTINCT status FROM harness.jobs WHERE brief_id IN (SELECT id FROM harness.briefs WHERE order_id = ${order.id})`).toEqual([{ status: 'cancelled' }]);
    await expect(countryOrders.cancel('moon', order.id, USER)).rejects.toThrow('already finished or cancelled');
    expect(await notes()).toEqual(['Tato ordered 30 questions for Moonland (Moon League, for Kick Off): The first moon league', 'Tato cancelled an order for Moonland: The first moon league']);
  });

  it('goes to a category that waits for Kick Off when it is the fullest, and says what can be chosen when there is none', async () => {
    await db.sql`INSERT INTO harness.policies (key, value) VALUES ('classic.kick_off.next', '["krill-clubs"]') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    expect(await countryOrders.create('moon', { about: 'x'.repeat(300), game: 'kick-off', difficulty: 'easy', count: 1 }, USER)).toMatchObject({ category: 'Krill Clubs', wanted: 1, about: 'x'.repeat(300) });
    await expect(countryOrders.create('mars', { about: 'Red clubs', game: 'kick-off', difficulty: 'easy', count: 1 }, USER)).rejects.toMatchObject({
      statusCode: 422, message: 'Marsland has no category of its own in Kick Off. You can choose: Moon Cup, Krill Clubs, Moon League.', details: { field: 'categoryId', categories: expect.arrayContaining([{ id: CUP, name: 'Moon Cup' }]) },
    });
    expect(await countryOrders.create('mars', { about: 'Red clubs', game: 'quiz', difficulty: 'easy', count: 1 }, USER)).toMatchObject({ category: 'Mars Clubs' });
    await expect(countryOrders.create('other', { about: 'Anything', game: 'quiz', difficulty: 'easy', count: 1 }, USER)).rejects.toMatchObject({ statusCode: 422 });
  });

  it('Free Kicks: without levels every category comes as before, and levels change what is drawn', async () => {
    const seen = new Set<string>();
    for (let i = 0; i < 12; i += 1) for (const q of await freeKicksRepo.pickQuestionCandidates(db.sql as never, [])) seen.add(q.category_id);
    for (const category of [CUP, LEAGUE, NEXT, FAR]) expect(seen.has(category)).toBe(true);
    const usual = await freeKicksRepo.pickQuestionCandidates(db.sql as never, []);
    // Set to never: only behind everything else, and still there when nothing else is.
    for (let i = 0; i < 12; i += 1) {
      const order = (await freeKicksRepo.pickQuestionCandidates(db.sql as never, [], [[CUP, 0]])).map((q) => q.category_id);
      expect(order).toHaveLength(usual.length);
      expect(order.slice(0, order.filter((c) => c !== CUP).length)).not.toContain(CUP);
    }
    const all = [...new Set((await db.sql<Array<{ id: string }>>`SELECT DISTINCT category_id AS id FROM questions WHERE category_id IS NOT NULL`).map((r) => r.id))];
    expect(await freeKicksRepo.pickQuestionCandidates(db.sql as never, [], all.map((id) => [id, 0] as const))).toHaveLength(usual.length);
    let first = 0;
    for (let i = 0; i < 40; i += 1) if ((await freeKicksRepo.pickQuestionCandidates(db.sql as never, [], [[LEAGUE, 200]]))[0]!.category_id === LEAGUE) first += 1;
    expect(first).toBeGreaterThan(20);
  });
});
