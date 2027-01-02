import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/** Opt-in, real PostgreSQL with all migrations applied: AGENT_WORK_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_hqagents */
const db = await vi.hoisted(async () => {
  const { default: connect } = await import('postgres');
  return { sql: connect(process.env.AGENT_WORK_TEST_DATABASE_URL ?? 'postgresql://localhost:1/unused', { max: 3 }) };
});
const { member, catalog, down } = vi.hoisted(() => ({ member: vi.fn(), down: { catalog: false, local: false, reads: 0, since: null as number | null }, catalog: { value: { categories: [] as Array<{ id: string; name: Record<string, string>; questions: number }>, merged: null } } }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; }, withStatementTimeout: async (fn: (tx: unknown) => Promise<unknown>) => { down.reads += 1; if (down.local) throw new Error('connection lost'); return db.sql.begin(fn as never); } }));
vi.mock('../../src/modules/hq/index.js', () => ({ hqService: { actingMember: member } }));
vi.mock('../../src/modules/room/games/zone-match/zone-match.categories.js', async (original) => ({
  ...(await original<object>()), zoneCategoryCatalog: { get: async () => { if (down.catalog) throw new Error('connection lost'); return catalog.value; }, read: async () => { if (down.catalog) throw new Error('connection lost'); return { value: catalog.value, oldSince: down.since }; } },
}));
const url = process.env.AGENT_WORK_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436|55439)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
const { countries } = await import('../../src/modules/harness/harness.countries.js');
const { countryOrders } = await import('../../src/modules/harness/harness.country-orders.js');
const { contentWishes } = await import('../../src/modules/harness/harness.wishes.js');
const { partyQuizCategories, STEERED } = await import('../../src/modules/harness/harness.market-mix.js');
const { releaseDay } = await import('../../src/modules/buscaminas/buscaminas.days.js');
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
    await db.sql`DELETE FROM harness.day_wishes WHERE market IN ('moon', 'mars')`;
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
    await db.sql`INSERT INTO questions (category_id, type, difficulty, prompt, status, ranked_eligible, visibility) SELECT ${CUP}::uuid, 'put_in_order', 'easy', jsonb_build_object('en', 'Order the moons ' || i), 'published', true, 'public' FROM generate_series(1, 4) i`;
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
    Object.assign(down, { catalog: false, local: false, reads: 0 });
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
      ['zone-match', 2, 6, 0.6, 0.3, 'category', ''], ['quiz', 1, 2, 0.2, 0.1, 'category', ''], ['auction', 1, 2, 0.2, 0.6, null, 'A pack kept for a country is one of those that can come up when everybody at the table is from there or plays in its language'],
      ['daily-challenges', 0, 0, 0, 0, 'category', ''], ['free-kicks', 0, 0, 0, 0, 'category', ''],
    ].sort((a, b) => (b[2] as number) - (a[2] as number) || (b[4] as number) - (a[4] as number)).map((r) => expect.arrayContaining(r)));
    expect(view.own).toEqual([{ id: NEXT, name: 'Krill Clubs', questions: 15, inKickOff: false }, { id: LEAGUE, name: 'Moon League', questions: 12, inKickOff: true }]);
    // Moonland is no place the daily makers know, so only its categories are there.
    expect(view.local).toMatchObject({ days: 30, boards: 0, packs: [], ahead: { 'grid-daily': 0, tenable: 0, 'football-race': 0, 'shared-player': 0 } });
    expect(view.local!.categories!.map((c) => [c.name, c.state, c.questions, c.bank, c.needs.names])).toEqual([['Moon League', 'open', 12, 12, false], ['Krill Clubs', 'bank', 0, 15, true]]);
    // Every quiz game by its own count: Free Kicks deals these.
    expect(view.local!.quiz['free-kicks']).toEqual([{ id: NEXT, name: 'Krill Clubs', questions: 15 }, { id: LEAGUE, name: 'Moon League', questions: 12 }]);
    expect(view.local).toMatchObject({ old: false, at: expect.any(String), countries: 1, teams: 0 });
    // Kick Off's list is an old one: so is what is said here.
    down.since = Date.parse('2026-01-01T00:00:00Z');
    try { expect((await countries.view('moon', 28)).local).toMatchObject({ old: true, at: '2026-01-01T00:00:00.000Z' }); } finally { down.since = null; }
    expect((await countries.view('other', 28)).local).toBeNull();
    await expect(countries.view('venus', 28)).rejects.toMatchObject({ statusCode: 404 });
    await expect(countries.game('moon', 'chess', 28)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('shows the categories of a game, and a level changes the chance at once', async () => {
    const before = await countries.game('moon', 'zone-match', 28);
    expect(before).toMatchObject({ key: 'zone-match', steer: 'category', offered: 14 });
    expect(before.rows.slice(0, 2)).toEqual([
      { key: LEAGUE, name: 'Moon League', home: 'moon', questions: 12, level: 'normal', by: null, setAt: null, chance: expect.closeTo(14 / 30, 5), offered: 6, picked: 3, banned: 1, answered: 15, correct: 9, plays: 4, people: 2,
        everyone: { offered: 6, picked: 3, banned: 1, answered: 15, correct: 9, plays: 4 }, worldCup: null, orderable: true },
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

  it('offers for an order exactly the categories the order takes', async () => {
    const usual = catalog.value.categories;
    // Kick Off plays it in every country, but questions for it can only be ordered from its own.
    catalog.value.categories = [...usual, { id: FAR, name: { en: 'Mars Clubs' }, questions: 40 }];
    try {
      for (const [market, takes] of [['moon', false], ['mars', true]] as const) {
        const rows = (await countries.game(market, 'zone-match', 28)).rows.filter((r) => CATEGORIES.includes(r.key as typeof LEAGUE));
        expect(rows.find((r) => r.key === FAR)!.orderable).toBe(takes);
        for (const r of rows) {
          const order = countryOrders.create(market, { about: 'The first moon league', game: 'kick-off', difficulty: 'easy', count: 1, categoryId: r.key }, USER);
          if (r.orderable) expect(await order).toMatchObject({ category: r.name });
          else await expect(order).rejects.toMatchObject({ statusCode: 422 });
        }
      }
      // What Kick Off takes, the quiz games take too: the page offers a Kick Off category for them.
      const { 'kick-off': kickOff, quiz } = await countryOrders.takes('moon');
      expect([...kickOff].every((id) => quiz.has(id))).toBe(true);
      expect((await countries.view('moon', 28)).local!.categories!.map((c) => [c.name, c.takes])).toEqual([['Moon League', { 'kick-off': true, quiz: true }], ['Krill Clubs', { 'kick-off': false, quiz: true }]]);
      expect((await countries.game('other', 'zone-match', 28)).rows[0]!.orderable).toBeNull();
    } finally { catalog.value.categories = usual; }
  });

  it('counts a day of Tic Tac Toe only when players get its board', async () => {
    const [released, waiting] = [randomUUID(), randomUUID()];
    const [release, ...criteria] = Array.from({ length: 7 }, () => randomUUID());
    const days = [0, 1].map((n) => new Date(Date.parse(`${releaseDay()}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10));
    const taken = await db.sql`DELETE FROM grid_daily_days WHERE day = ANY(${days}::date[]) RETURNING *`;
    try {
      await db.sql.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = 'replica'`;
        for (const id of [released, waiting]) await tx`INSERT INTO football_grid_boards (id, release_id, version, row_criteria, column_criteria, difficulty, familiarity_score, canonical_checksum, approved_by, published_at, theme)
          VALUES (${id}, ${release!}, 1, ${criteria.slice(0, 3)}::uuid[], ${criteria.slice(3)}::uuid[], 'easy', 50, ${id}, 'test', now(), 'argentina')`;
      });
      await db.sql`INSERT INTO grid_daily_days (day, number, content_version, board) VALUES (${days[0]!}, 99001, 1, ${db.sql.json({ boardId: released, checksum: released })}), (${days[1]!}, 99002, 2, ${db.sql.json({ boardId: waiting, checksum: waiting, reserved: 'run' })})`;
      expect((await countries.view('ar', 28)).local!.ahead['grid-daily']).toBe(1);
    } finally {
      await db.sql`DELETE FROM grid_daily_days WHERE number IN (99001, 99002)`;
      // Published boards cannot be deleted in the ordinary way.
      await db.sql.begin(async (tx) => { await tx`SET LOCAL session_replication_role = 'replica'`; await tx`DELETE FROM football_grid_boards WHERE id = ANY(${[released, waiting]}::uuid[])`; });
      if (taken.length) await db.sql`INSERT INTO grid_daily_days ${db.sql(taken as never)}`;
    }
  });

  it('finds what was asked for one country behind hundreds of newer wishes of others, and can cancel it', async () => {
    const order = await countryOrders.create('moon', { about: 'The first moon league', game: 'kick-off', difficulty: 'easy', count: 1 }, USER);
    const [wish] = await db.sql<[{ id: string }]>`INSERT INTO harness.day_wishes (game, market, about, amount, requested_by, created_at) VALUES ('pistas', 'moon', 'Moon keepers', 5, 'Tato', now() - interval '1 day') RETURNING id`;
    await db.sql`INSERT INTO harness.day_wishes (game, market, about, amount, requested_by) SELECT 'pistas', 'mars', 'Mars keepers', 5, 'Tato' FROM generate_series(1, 205)`;
    expect((await contentWishes.desk()).asked.some((a) => a.id === wish.id)).toBe(false);
    expect((await contentWishes.askedFor('moon')).asked.map((a) => [a.id, a.game, a.market])).toEqual([[order.id, 'zone-match', 'moon'], [wish.id, 'pistas', 'moon']]);
    expect(await contentWishes.cancel(order.id, USER)).toMatchObject({ id: order.id, market: 'moon', status: 'cancelled' });
  });

  it('knows that footballers were asked for lately, however long the list is', async () => {
    const lately = async () => (await contentWishes.askedFor('moon')).peopleLately;
    const ask = (game: string, days: number, state = 'open') => db.sql`INSERT INTO harness.day_wishes (game, market, about, amount, requested_by, state, created_at) VALUES (${game}, 'moon', 'Moon keepers', 5, 'Tato', ${state}, now() - make_interval(days => ${days}))`;
    await ask('pistas', 15);
    await ask('pistas', 1, 'cancelled');
    expect(await lately()).toBe(false);
    await ask('pistas', 1);
    await db.sql`INSERT INTO harness.day_wishes (game, market, amount, requested_by) SELECT 'tenable', 'moon', 1, 'Tato' FROM generate_series(1, 205)`;
    const answer = await contentWishes.askedFor('moon');
    expect([answer.peopleLately, answer.asked.some((a) => a.game === 'pistas')]).toEqual([true, false]);
  });

  it('counts for Party Quiz only questions with four answers', async () => {
    const [party, old] = await Promise.all([partyQuizCategories(), STEERED.quiz!.categories()]);
    expect([party, old].map((list) => list.find((c) => c.id === CUP)?.questions)).toEqual([20, 24]);
  });

  it('counts only the Tic Tac Toe boards a match can be dealt', async () => {
    const count = async () => { countries.clearCache(); return (await countries.view('ar', 28)).local!.boards; };
    const before = await count();
    const releases = [randomUUID(), randomUUID()];
    const release = releases[0]!;
    const boards = Array.from({ length: 5 }, () => randomUUID());
    const criteria = Array.from({ length: 6 }, () => randomUUID());
    await db.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = 'replica'`;
      for (const [i, id] of releases.entries()) await tx`INSERT INTO football_grid_content_releases (id, version, status, alias_version, resolver_policy_version, manifest_checksum, approved_by, approved_at, published_at) VALUES (${id}, ${99003 + i}, 'published', 1, 1, ${id}, 'test', now(), now())`;
      for (const [i, id] of boards.entries()) await tx`INSERT INTO football_grid_boards (id, release_id, version, row_criteria, column_criteria, difficulty, familiarity_score, canonical_checksum, approved_by, published_at, theme)
        VALUES (${id}, ${releases[i === 4 ? 1 : 0]!}, 1, ${criteria.slice(0, 3)}::uuid[], ${criteria.slice(3)}::uuid[], 'easy', 50, ${i === 4 ? boards[3]! : id}, 'test', now(), 'argentina')`;
      // The first belongs to a day, the second is taken out; the last is the fourth, published once more.
      await tx`INSERT INTO grid_daily_days (day, number, content_version, board) VALUES ('2099-01-01', 99003, 3, ${tx.json({ boardId: boards[0]!, checksum: boards[0]! })})`;
      await tx`INSERT INTO football_grid_content_quarantines (release_id, board_id, action, reason, actor) VALUES (${release}, ${boards[1]!}, 'disable', 'test', 'test')`;
    });
    try { expect(await count() - before).toBe(2); } finally {
      await db.sql.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = 'replica'`;
        await tx`DELETE FROM grid_daily_days WHERE number = 99003`;
        await tx`DELETE FROM football_grid_content_quarantines WHERE release_id = ${release}`;
        await tx`DELETE FROM football_grid_boards WHERE release_id = ANY(${releases}::uuid[])`;
        await tx`DELETE FROM football_grid_content_releases WHERE id = ANY(${releases}::uuid[])`;
      });
    }
  });

  it('opens without the parts that cannot be read, and says which', async () => {
    down.catalog = true;
    const half = await countries.view('moon', 28);
    expect(half.own.map((c) => c.inKickOff)).toEqual([null, null]);
    expect(half.local).toMatchObject({ categories: null, boards: 0 });
    countries.clearCache();
    Object.assign(down, { catalog: false, local: true, reads: 0 });
    expect((await countries.view('moon', 28)).local).toBeNull();
    expect((await countries.view('mars', 28)).local).toBeNull();
    // The second country did not ask the database for the same again.
    expect(down.reads).toBe(1);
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
    await expect(countries.setLevels('moon', 'auction', { keys: [CUP], level: 'more' }, 28, USER)).rejects.toMatchObject({ statusCode: 422, message: 'A pack kept for a country is one of those that can come up when everybody at the table is from there or plays in its language' });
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
    expect((await countries.view('moon', 28)).orders).toEqual([{ ...order, made: 4, live: 2, places: { kickOff: 0, bank: 0, country: 0, hidden: 0, off: 2 }, out: 1, status: 'writing' }]);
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
