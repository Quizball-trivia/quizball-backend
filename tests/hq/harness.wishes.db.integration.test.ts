import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';
import { text } from './daily-makers.fixtures.js';

/** Opt-in, real PostgreSQL with every migration applied: WISHES_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_wishes */
const db = await vi.hoisted(async () => {
  const { default: connect } = await import('postgres');
  return { sql: connect(process.env.WISHES_TEST_DATABASE_URL ?? 'postgresql://localhost:1/unused', { max: 4, onnotice: () => undefined, connection: { session_replication_role: 'replica' } as never }) };
});
const { member } = vi.hoisted(() => ({ member: vi.fn() }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; }, withStatementTimeout: (read: (tx: unknown) => Promise<unknown>) => db.sql.begin(read as never) }));
vi.mock('../../src/modules/hq/index.js', () => ({ hqService: { actingMember: member } }));
const url = process.env.WISHES_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
const { contentWishes, tooFewBoards } = await import('../../src/modules/harness/harness.wishes.js');
const { drawnDays } = await import('../../src/modules/harness/harness.days.drawn.js');
const { bringForward } = await import('../../src/modules/harness/harness.wishes.days.js');
const { answerAdds } = await import('../../src/modules/harness/harness.answer-adds.js');
const { dayBuilder } = await import('../../src/modules/harness/harness.days.js');
const { releaseDay } = await import('../../src/modules/grid-daily/grid-daily.days.js');
const { invalidateMarketsCache } = await import('../../src/modules/markets/index.js');

const RELEASE = 'invented-wishes';
const TODAY = releaseDay(new Date());
const day = (n: number) => new Date(Date.parse(`${TODAY}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const eids = (from: number) => Array.from({ length: 10 }, (_, i) => `00000000-0000-4000-9000-${String(from * 10 + i).padStart(12, '0')}`);
const list = (from: number) => ({ kind: 'player', tier: 'medium', title: text(`Invented ten ${from}`), note: null, asOf: null, slots: eids(from).map((eid, i) => ({ eid, figure: { value: 40 - i, unit: 'goals' } })) });
const set = (key: string, value: unknown) => db.sql`INSERT INTO harness.policies (key, value, note) VALUES (${key}, ${db.sql.json(value as never)}, 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;

describe.skipIf(!url)('asking for content, from the database', { timeout: 60_000 }, () => {
  let settings: Array<{ key: string; value: unknown }> = [];
  beforeAll(async () => {
    settings = await db.sql`SELECT key, value FROM harness.policies WHERE key LIKE 'days.%'`;
    await db.sql`INSERT INTO markets (code, name, countries) VALUES ('tr', 'Turkey', '{TR}'), ('ar', 'Argentina', '{AR}') ON CONFLICT DO NOTHING`;
    invalidateMarketsCache();
    await db.sql`INSERT INTO wordgame_releases (id, fingerprint, matcher_version, players) VALUES (${RELEASE}, ${RELEASE}, 1, 200) ON CONFLICT DO NOTHING`;
    const men = Array.from({ length: 20 }, (_, i) => eids(i)).flat();
    await db.sql`INSERT INTO wordgame_players ${db.sql(men.map((pid, i) => ({ release_id: RELEASE, pid, name: `Zorquib ${i} Vlemson`, game_name: `zorquib ${i} vlemson`, fame: 50, aliases: [] as string[] })))} ON CONFLICT DO NOTHING`;
    await db.sql`INSERT INTO harness.agents (slug, name, team, provider, model, primary_account) VALUES ('day-builder', 'Day Builder', 'making', 'codex', 'gpt-9-sol', 'moon-test') ON CONFLICT DO NOTHING`;
  });
  beforeEach(async () => {
    for (const t of ['harness.day_wish_days', 'harness.day_wishes', 'tenable_days', 'tenable_content_ledger', 'harness.top_lists', 'harness.day_rounds', 'pistas_days', 'grid_daily_days', 'shared_player_days', 'harness.answer_finds', 'harness.answer_hunts', 'harness.quality_readings', 'harness.content_marks', 'harness.day_readings']) await db.sql`DELETE FROM ${db.sql(t)}`;
    await db.sql`DELETE FROM harness.jobs WHERE kind = 'round_plan'`;
    await db.sql`DELETE FROM room_pool WHERE game = 'tenable'`;
    member.mockResolvedValue({ kind: 'human', status: 'active', name: 'Ann' });
    await set('days.tenable.judge', false);
    await set('days.tenable.ahead', 9);
    for (const game of ['tenable', 'pistas', 'grid-daily']) await set(`days.${game}.store`, true);
  });
  afterAll(async () => {
    await db.sql`DELETE FROM harness.policies WHERE key IN ('days.pistas.store', 'days.grid-daily.store', 'days.grid-daily.ahead')`;
    for (const s of settings) await set(s.key, s.value);
    await db.sql.end();
  });

  const wait = (key: string, about: string, from: number) => db.sql`INSERT INTO harness.top_lists (topic_key, family, about, list) VALUES (${key}, ${key}, ${db.sql.array([about])}, ${db.sql.json(list(from) as never)})`;
  const tops = async () => new Map((await db.sql<Array<{ day: string; number: number; key: string }>>`SELECT day::text AS day, number, list->>'topicKey' AS key FROM tenable_days ORDER BY day`).map((r) => [r.day, r]));
  const askedFor = async (id: string) => (await contentWishes.desk()).asked.find((a) => a.id === id)!;
  const until = async (ok: () => Promise<boolean>) => { for (let i = 0; i < 100 && !(await ok()); i += 1) await new Promise((r) => setTimeout(r, 50)); expect(await ok()).toBe(true); };

  it('makes a Top 10 day about the country and brings it forward; the day it takes moves, and nothing is lost', async () => {
    // Every day HQ keeps ready is stored already, with ordinary lists.
    for (let i = 0; i < 10; i += 1) {
      await wait(`plain-${i}`, `league:moon-${i}`, i);
      const stored = { id: `plain-${i}`, topicKey: `plain-${i}`, release: RELEASE, matcher: 1, ...list(i) };
      await db.sql`INSERT INTO tenable_days (day, number, content_version, list) VALUES (${day(i)}, ${100 + i}, ${i + 1}, ${db.sql.json(stored as never)})`;
      await db.sql`INSERT INTO tenable_content_ledger (side, list_id, topic_key, kind, eids, day) VALUES ('day', ${`plain-${i}`}, ${`plain-${i}`}, 'player', ${db.sql.array(eids(i))}, ${day(i)})`;
    }
    for (const i of [11, 12]) await wait(`mars-${i}`, 'league:mars', i);
    for (const i of [13, 14]) await wait(`home-${i}`, 'league:tr1', i);
    expect((await contentWishes.desk()).games.tenable).toMatchObject({ keeps: 9, offer: { kind: 'days', markets: [{ market: 'tr', left: 2 }] } });

    await expect(contentWishes.create({ game: 'tenable', market: 'tr', amount: 3, difficulty: 'mixed' }, 'ann')).rejects.toThrow('Only 2 are left for Turkey.');
    await expect(contentWishes.create({ game: 'tenable', market: 'ar', amount: 1, difficulty: 'mixed' }, 'ann')).rejects.toThrow('nothing about Argentina');
    const before = await tops();
    const { id } = await contentWishes.create({ game: 'tenable', market: 'tr', amount: 1, difficulty: 'mixed' }, 'ann');
    await until(async () => (await askedFor(id)).status === 'done');

    expect(await askedFor(id)).toMatchObject({ kind: 'days', game: 'tenable', market: 'tr', wanted: 1, ready: 1, days: [day(3)], by: 'Ann' });
    const after = await tops();
    expect(after.get(day(3))!.key).toMatch(/^home-/);
    expect(after.get(day(3))!.number).toBe(before.get(day(3))!.number);
    expect(after.get(day(10))!.key).toBe('plain-3');
    expect(after.size).toBe(11);
    for (const i of [0, 1, 2, 4, 9]) expect(after.get(day(i))!.key).toBe(`plain-${i}`);
    // What the game keeps by day went along.
    expect(await db.sql`SELECT topic_key AS key FROM tenable_content_ledger WHERE day IN (${day(3)}, ${day(10)}) ORDER BY day`).toEqual([{ key: after.get(day(3))!.key }, { key: 'plain-3' }]);
    // Nothing more is made for a wish that has its day.
    expect(await drawnDays.build('tenable', 'test')).toEqual([]);
    await expect(contentWishes.cancel(id, 'ann')).rejects.toThrow('already finished');
  });

  it('takes along all HQ keeps under a day’s name, and an answer added there can still be taken out', async () => {
    const pair = (n: number) => {
      const side = (c: string) => ({ key: `${c}${n}`, label: text(`Moon ${c}${n}`), crest: `club:${c}${n}` });
      return { id: `sp-${String(n).padStart(22, '0')}`, release: RELEASE, a: side('a'), b: side('b'), accepted: eids(n), examples: 4 };
    };
    const pairs = (n: number) => ({ release: RELEASE, pairs: Array.from({ length: 10 }, (_, i) => pair(n * 10 + i)) });
    for (let i = 0; i < 6; i += 1) await db.sql`INSERT INTO shared_player_days (day, number, content_version, pairs) VALUES (${day(i)}, ${50 + i}, ${i + 1}, ${db.sql.json(pairs(i) as never)})`;
    const [wish] = await db.sql<[{ id: string }]>`INSERT INTO harness.day_wishes (game, market, amount, requested_by) VALUES ('shared-player', 'tr', 1, 'Ann') RETURNING id`;
    await db.sql`INSERT INTO harness.day_wish_days (game, day, wish_id) VALUES ('shared-player', ${day(5)}, ${wish.id})`;
    const change = { table: 'shared_player_days' as const, key: day(3), at: pair(32).id, added: [eids(32)[9]!] };
    for (const n of [3, 5]) {
      await db.sql`INSERT INTO harness.quality_readings (game, shelf, item_id, item_group, title, verdict, model) VALUES ('shared-player', 'days', ${`${day(n)}:2`}, ${day(n)}, ${`Pair ${n}`}, 'good', 'test')`;
      await db.sql`INSERT INTO harness.content_marks (game, shelf, item_id, mark, title, member, member_id) VALUES ('shared-player', 'days', ${`${day(n)}:2`}, 'bad', ${`Pair ${n}`}, 'Ann', 'ann')`;
      await db.sql`INSERT INTO harness.answer_finds (game, question_id, question, day, answer, cause, verdict, state, change) VALUES ('shared-player', ${`${day(n)}:2`}, ${`Pair ${n}`}, ${day(n)}, 'Zorquib', 'missing', 'right', 'added', ${db.sql.json({ ...change, key: day(n) } as never)})`;
      await db.sql`INSERT INTO harness.answer_hunts (game, step, questions) VALUES ('shared-player', 'done', ${db.sql.json([{ id: `${day(n)}:2`, day: day(n), title: `Pair ${n}`, kind: 'many' }])})`;
      await db.sql`INSERT INTO harness.day_readings (game, status, made, seen, result, finished_at) VALUES ('shared-player', 'done', ${db.sql.json([{ day: day(n), version: String(n + 1), items: [] }])}, '', ${db.sql.json({ stored: [day(n)], kept: [], again: [] })}, now())`;
    }
    await db.sql.begin((tx) => bringForward(tx as never, 'shared-player', 'shared_player_days', TODAY, [day(5)]));

    expect(await db.sql`SELECT day::text AS day, content_version::int AS v, number FROM shared_player_days WHERE day IN (${day(3)}, ${day(5)}) ORDER BY day`).toEqual([{ day: day(3), v: 6, number: 53 }, { day: day(5), v: 4, number: 55 }]);
    const gone = [{ n: 'Pair 3', id: `${day(5)}:2` }, { n: 'Pair 5', id: `${day(3)}:2` }];
    expect(await db.sql`SELECT title AS n, item_id AS id FROM harness.quality_readings WHERE left(item_id, 10) = item_group ORDER BY 1`).toEqual(gone);
    expect(await db.sql`SELECT title AS n, item_id AS id FROM harness.content_marks ORDER BY 1`).toEqual(gone);
    expect(await db.sql`SELECT question AS n, question_id AS id FROM harness.answer_finds WHERE left(question_id, 10) = day::text AND change->>'key' = day::text ORDER BY 1`).toEqual(gone);
    expect(await db.sql`SELECT q->>'title' AS n, q->>'id' AS id FROM harness.answer_hunts, jsonb_array_elements(questions) q WHERE left(q->>'id', 10) = q->>'day' ORDER BY 1`).toEqual(gone);
    expect(await db.sql`SELECT made->0->>'version' AS v, result->'stored'->>0 AS day FROM harness.day_readings WHERE made->0->>'day' = result->'stored'->>0 ORDER BY 1`).toEqual([{ v: '4', day: day(5) }, { v: '6', day: day(3) }]);

    // Even one written down under the old day finds its pair.
    expect(await db.sql.begin((tx) => answerAdds.write(tx as never, change, 'remove'))).toEqual(change.added);
    expect(await db.sql`SELECT jsonb_array_length(pairs->'pairs'->2->'accepted') AS n FROM shared_player_days WHERE day = ${day(5)}`).toEqual([{ n: 9 }]);
    // A pair that is nowhere is not "gone already".
    expect(await db.sql.begin((tx) => answerAdds.write(tx as never, { ...change, at: 'sp-nowhere' }, 'remove'))).toBeNull();
  });

  it('leaves a day that was put right and can be undone where it is, whichever of the two it would be', async () => {
    const [wish] = await db.sql<[{ id: string }]>`INSERT INTO harness.day_wishes (game, market, amount, requested_by) VALUES ('shared-player', 'tr', 1, 'Ann') RETURNING id`;
    for (let i = 0; i < 6; i += 1) await db.sql`INSERT INTO shared_player_days (day, number, content_version, pairs) VALUES (${day(i)}, ${50 + i}, ${i + 1}, '{"pairs":[]}')`;
    await db.sql`INSERT INTO harness.day_wish_days (game, day, wish_id) VALUES ('shared-player', ${day(5)}, ${wish.id})`;
    const right = (n: number) => db.sql`INSERT INTO harness.replaced_days (game, day, number, content_version, content, kept, new_version, plan) VALUES ('shared-player', ${day(n)}, ${50 + n}, 99, '{}', '{}', ${n + 1}, 'invented')`;
    const go = async () => {
      await db.sql.begin((tx) => bringForward(tx as never, 'shared-player', 'shared_player_days', TODAY, [day(5)]));
      return (await db.sql<Array<{ v: number }>>`SELECT content_version::int AS v FROM shared_player_days ORDER BY day`).map((r) => r.v);
    };
    try {
      // The new day itself has such a record: nothing moves.
      await right(5);
      expect(await go()).toEqual([1, 2, 3, 4, 5, 6]);
      // The day it would have taken has one: the next takes its place.
      await db.sql`UPDATE harness.replaced_days SET day = ${day(3)}, new_version = 4`;
      expect(await go()).toEqual([1, 2, 3, 4, 6, 5]);
    } finally { await db.sql`DELETE FROM harness.replaced_days WHERE plan = 'invented'`; }
  });

  it('leaves the made day of a cancelled wish alone, and moves what the Answer Tester keeps of a Tic Tac Toe day', async () => {
    for (let i = 0; i < 8; i += 1) await db.sql`INSERT INTO grid_daily_days (day, number, content_version, board) VALUES (${day(i)}, ${10 + i}, ${i + 1}, ${db.sql.json({ boardId: randomUUID(), checksum: `sum-${i}` })})`;
    const wish = async (state: string, on: string) => {
      const [w] = await db.sql<[{ id: string }]>`INSERT INTO harness.day_wishes (game, market, amount, requested_by, state) VALUES ('grid-daily', 'tr', 1, 'Ann', ${state}) RETURNING id`;
      await db.sql`INSERT INTO harness.day_wish_days (game, day, wish_id) VALUES ('grid-daily', ${on}, ${w.id})`;
    };
    await wish('cancelled', day(3));
    await wish('open', day(7));
    await db.sql`INSERT INTO harness.answer_hunts (game, step, questions) VALUES ('daily-tic-tac-toe', 'done', ${db.sql.json([{ id: `${day(7)}:0`, day: day(7), title: 'Square', kind: 'many' }])})`;
    await db.sql`INSERT INTO harness.answer_finds (game, question_id, question, day, answer, cause, verdict, state) VALUES ('daily-tic-tac-toe', ${`${day(7)}:0`}, 'Square', ${day(7)}, 'Zorquib', 'missing', 'wrong', 'closed')`;
    await db.sql.begin((tx) => bringForward(tx as never, 'grid-daily', 'grid_daily_days', TODAY, [day(7)]));
    expect(await db.sql`SELECT day::text AS day, board->>'checksum' AS sum FROM grid_daily_days WHERE day >= ${day(3)} ORDER BY day`).toEqual([[3, 3], [4, 4], [5, 7], [6, 6], [7, 5]].map(([d, sum]) => ({ day: day(d!), sum: `sum-${sum}` })));
    expect(await db.sql`SELECT day::text AS day FROM harness.day_wish_days ORDER BY 1`).toEqual([{ day: day(3) }, { day: day(5) }]);
    expect(await db.sql`SELECT f.question_id AS id, f.day::text AS day, h.questions->0->>'id' AS asked FROM harness.answer_finds f, harness.answer_hunts h`).toEqual([{ id: `${day(5)}:0`, day: day(5), asked: `${day(5)}:0` }]);
  });

  it('gives the days of a cancelled wish back, but leaves what is made', async () => {
    for (const i of [13, 14, 15]) await wait(`home-${i}`, 'league:tr1', i);
    const [wish] = await db.sql<[{ id: string }]>`INSERT INTO harness.day_wishes (game, market, amount, requested_by) VALUES ('tenable', 'tr', 3, 'Ann') RETURNING id`;
    await db.sql`INSERT INTO harness.day_wish_days (game, day, wish_id) VALUES ('tenable', ${day(5)}, ${wish.id}), ('tenable', ${day(6)}, ${wish.id})`;
    await db.sql`INSERT INTO tenable_days (day, number, content_version, list) VALUES (${day(5)}, 5, 1, ${db.sql.json({ id: 'x', topicKey: 'x', release: RELEASE, matcher: 1, ...list(15) } as never)})`;
    expect(await askedFor(wish.id)).toMatchObject({ status: 'writing', made: 2, ready: 1 });
    expect(await contentWishes.cancel(wish.id, 'ann')).toMatchObject({ status: 'cancelled', ready: 1, days: [day(5)] });
    expect(await db.sql`SELECT day::text AS day FROM harness.day_wish_days`).toEqual([{ day: day(5) }]);
  });

  it('draws a Tic Tac Toe day from the country’s own boards, and an ordinary one when they run out', async () => {
    const release = randomUUID();
    await db.sql`DELETE FROM football_grid_board_difficulty`;
    await db.sql`DELETE FROM football_grid_boards`;
    await db.sql`DELETE FROM football_grid_content_releases`;
    await db.sql`DELETE FROM football_grid_matches`;
    await db.sql`INSERT INTO football_grid_content_releases (id, version, status, alias_version, resolver_policy_version, manifest_checksum, approved_by, approved_at, published_at) VALUES (${release}, 7, 'published', 1, 1, ${'invented'.repeat(5)}, 'test', now(), now())`;
    const board = async (theme: string) => {
      const [b] = await db.sql<[{ id: string }]>`INSERT INTO football_grid_boards (release_id, version, row_criteria, column_criteria, difficulty, familiarity_score, canonical_checksum, approved_by, published_at, theme)
        VALUES (${release}, 1, ${[1, 2, 3].map(() => randomUUID())}, ${[1, 2, 3].map(() => randomUUID())}, 'easy', 50, ${randomUUID().repeat(2)}, 'test', now(), ${theme}) RETURNING id`;
      await db.sql`INSERT INTO football_grid_board_difficulty (board_id, answers, correct, predicted_rate, score, weakest_cell_index, weakest_cell_rate, basis, suggested, verdict, cells) VALUES (${b.id}, 0, 0, 0.8, 0.8, 0, 0.5, 'predicted', 'easy', 'keep', '[]')`;
      return b.id;
    };
    const wishes = () => db.sql`SELECT day::text AS day, plain FROM harness.day_wish_days ORDER BY plain`;
    const home = await board('argentina');
    for (let i = 0; i < 6; i += 1) await board('european');
    await set('days.grid-daily.ahead', 4);
    expect(await drawnDays.build('grid-daily', 'test')).toHaveLength(5);
    await db.sql`INSERT INTO harness.day_wishes (game, market, amount, requested_by) VALUES ('grid-daily', 'ar', 2, 'Ann')`;
    expect(await drawnDays.build('grid-daily', 'test')).toHaveLength(2);
    const rows = await db.sql<Array<{ day: string; id: string }>>`SELECT day::text AS day, board->>'boardId' AS id FROM grid_daily_days ORDER BY day`;
    expect(rows).toHaveLength(7);
    // One of the two has nothing of the country, and the wish says so.
    expect(await wishes()).toMatchObject([{ day: day(3), plain: false }, { plain: true }]);
    expect((await contentWishes.desk()).asked[0]).toMatchObject({ status: 'done', ready: 2, plain: 1 });
    expect(rows[3]).toEqual({ day: day(3), id: home });
    expect(new Set(rows.map((r) => r.id)).size).toBe(7);
  });

  it('does not publish a reservation a dead run left behind when its board, or the whole release, was switched off since', async () => {
    const [release, other] = [randomUUID(), randomUUID()];
    for (const [i, id] of [release, other].entries()) await db.sql`INSERT INTO football_grid_content_releases (id, version, status, alias_version, resolver_policy_version, manifest_checksum, approved_by, approved_at, published_at) VALUES (${id}, ${9_200 + i}, 'published', '1', '1', ${`${i}`.repeat(64)}, 'test', now(), now())`;
    await db.sql`DELETE FROM football_grid_boards`;
    const board = async (i: number, of = release) => {
      const checksum = `zorq-dead-${String(i).padStart(30, '0')}`;
      const [b] = await db.sql<[{ id: string }]>`INSERT INTO football_grid_boards (release_id, version, row_criteria, column_criteria, difficulty, familiarity_score, canonical_checksum, approved_by, published_at, theme)
        VALUES (${of}, 1, ${Array.from({ length: 3 }, () => randomUUID())}::uuid[], ${Array.from({ length: 3 }, () => randomUUID())}::uuid[], 'easy', ${90 - i}, ${checksum}, 'test', now(), 'european') RETURNING id`;
      await db.sql`INSERT INTO football_grid_board_difficulty (board_id, answers, correct, predicted_rate, score, weakest_cell_index, weakest_cell_rate, basis, suggested, verdict, cells) VALUES (${b.id}, 10, 8, 0.8, 0.8, 0, 0.5, 'predicted', 'easy', 'keep', '[]')`;
      return { id: b.id, checksum };
    };
    const [off, gone, back, ...good] = [await board(1), await board(2, other), await board(3), await board(4), await board(5), await board(6)];
    await set('days.grid-daily.ahead', 3);
    for (const [n, b] of [off, gone, back].entries()) await db.sql`INSERT INTO grid_daily_days (day, number, content_version, board) VALUES (${day(n + 1)}, ${20 + n}, ${n + 1}, ${db.sql.json({ boardId: b!.id, checksum: b!.checksum, reserved: 'zorq-dead' })})`;
    const say = (of: string, id: string | null, action: string, at: number) => db.sql`INSERT INTO football_grid_content_quarantines (release_id, board_id, action, reason, actor, created_at) VALUES (${of}, ${id}, ${action}, 'zorq', 'test', now() + ${`${at} seconds`}::interval)`;
    await say(release, off!.id, 'disable', 0); await say(other, null, 'disable', 0);
    // This one was switched off and on again: it is as good as ever.
    await say(release, back!.id, 'disable', 0); await say(release, back!.id, 'enable', 1);
    try {
      await drawnDays.build('grid-daily', 'test');
      const now = await db.sql<Array<{ day: string; id: string; reserved: boolean }>>`SELECT day::text AS day, board->>'boardId' AS id, jsonb_exists(board, 'reserved') AS reserved FROM grid_daily_days ORDER BY day`;
      expect(now.map((d) => [d.day, d.reserved])).toEqual([0, 1, 2, 3].map((n) => [day(n), false]));
      expect(now.map((d) => d.id)).not.toContain(off!.id);
      expect(now.map((d) => d.id)).not.toContain(gone!.id);
      expect(now.find((d) => d.day === day(3))!.id).toBe(back!.id);
      expect(now.filter((d) => good.some((b) => b.id === d.id))).toHaveLength(3);

      // And one that is switched off between the check and the publishing: the run stands at a day it will drop while that happens.
      await db.sql`DELETE FROM grid_daily_days`;
      const late = good[0]!;
      for (const [n, b] of [off, late].entries()) await db.sql`INSERT INTO grid_daily_days (day, number, content_version, board) VALUES (${day(n + 1)}, ${20 + n}, ${n + 1}, ${db.sql.json({ boardId: b!.id, checksum: b!.checksum, reserved: 'zorq-dead' })})`;
      const { default: connect } = await import('postgres');
      const own = connect(url!, { max: 3, onnotice: () => undefined });
      const [older, holds] = [await own.reserve(), await own.reserve()];
      try {
        // The run waits for every transaction older than its take-over: time to hold the day it will want to drop.
        await older`BEGIN`; await older`SELECT 1 FROM football_grid_boards LIMIT 1`;
        const drawing = drawnDays.build('grid-daily', 'test');
        await vi.waitFor(async () => expect((await own`SELECT board->>'reserved' AS by FROM grid_daily_days WHERE day = ${day(1)}`)[0]!.by).not.toBe('zorq-dead'), { timeout: 5_000 });
        await holds`BEGIN`; await holds`SELECT 1 FROM grid_daily_days WHERE day = ${day(1)} FOR UPDATE`;
        await older`COMMIT`;
        await vi.waitFor(async () => expect((await own`SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE NOT l.granted AND a.datname = current_database()`).length).toBeGreaterThan(0), { timeout: 8_000 });
        await say(release, late.id, 'disable', 0);
        await holds`COMMIT`;
        await drawing;
        const then = await db.sql<Array<{ id: string; reserved: boolean }>>`SELECT board->>'boardId' AS id, jsonb_exists(board, 'reserved') AS reserved FROM grid_daily_days`;
        for (const b of [off, late]) expect(then.map((d) => d.id)).not.toContain(b!.id);
        expect(then.every((d) => !d.reserved)).toBe(true);
      } finally { older.release(); holds.release(); await own.end(); }
    } finally {
      await db.sql`DELETE FROM football_grid_content_quarantines`; await db.sql`DELETE FROM grid_daily_days`; await db.sql`DELETE FROM football_grid_boards`;
      await db.sql`DELETE FROM football_grid_content_releases WHERE id = ANY(${[release, other]}::uuid[])`;
    }
  });

  it('does not call a board that is only held for its day done, and lets the wish be cancelled', async () => {
    const wish = async (n: number, more: object) => {
      const [w] = await db.sql<[{ id: string }]>`INSERT INTO harness.day_wishes (game, market, amount, requested_by) VALUES ('grid-daily', 'ar', 1, 'Ann') RETURNING id`;
      await db.sql`INSERT INTO harness.day_wish_days (game, day, wish_id) VALUES ('grid-daily', ${day(n)}, ${w.id})`;
      await db.sql`INSERT INTO grid_daily_days (day, number, content_version, board) VALUES (${day(n)}, ${20 + n}, ${n + 1}, ${db.sql.json({ boardId: randomUUID(), checksum: `held-${n}`, ...more })})`;
      return w.id;
    };
    const [held, out] = [await wish(1, { reserved: 'run' }), await wish(2, {})];
    expect(await askedFor(held)).toMatchObject({ status: 'writing', made: 1, ready: 0, held: 1, days: [] });
    expect(await askedFor(out)).toMatchObject({ status: 'done', ready: 1, held: 0, days: [day(2)] });
    expect(await contentWishes.cancel(held, 'ann')).toMatchObject({ status: 'cancelled' });
    await expect(contentWishes.cancel(out, 'ann')).rejects.toThrow('already finished');
  });

  describe('cancelling while a board is held for its day', () => {
    const held = async () => {
      await set('days.grid-daily.ahead', 0);
      const [w] = await db.sql<[{ id: string }]>`INSERT INTO harness.day_wishes (game, market, amount, requested_by) VALUES ('grid-daily', 'ar', 1, 'Ann') RETURNING id`;
      await db.sql`INSERT INTO harness.day_wish_days (game, day, wish_id) VALUES ('grid-daily', ${day(2)}, ${w.id})`;
      await db.sql`INSERT INTO grid_daily_days (day, number, content_version, board) VALUES (${TODAY}, 20, 1, ${db.sql.json({ boardId: randomUUID(), checksum: 'plain' })}), (${day(2)}, 22, 2, ${db.sql.json({ boardId: randomUUID(), checksum: 'held', reserved: 'run' })})`;
      return w.id;
    };
    const left = async () => ({
      boards: (await db.sql`SELECT board->>'checksum' AS sum FROM grid_daily_days ORDER BY day`).map((r) => r.sum as string),
      days: (await db.sql`SELECT day::text AS day FROM harness.day_wish_days`).map((r) => r.day as string),
      states: (await db.sql`SELECT state FROM harness.day_wishes`).map((r) => r.state as string),
    });
    const waiting = async () => (await db.sql<[{ n: number }]>`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_database d ON d.oid = l.database WHERE d.datname = current_database() AND l.locktype = 'advisory' AND NOT l.granted`)[0].n;

    it('cancelled first: the board and the day are free again, and no run puts it into the game', async () => {
      const id = await held();
      expect(await contentWishes.cancel(id, 'ann')).toMatchObject({ status: 'cancelled', made: 0, ready: 0, days: [] });
      expect(await left()).toEqual({ boards: ['plain'], days: [], states: ['cancelled'] });
      expect(await drawnDays.build('grid-daily', 'test')).toEqual([]);
      expect((await left()).boards).toEqual(['plain']);
    });

    it('cancelled while a run that took it over waits to publish: that run finds nothing of it', async () => {
      const id = await held();
      const other = await db.sql.reserve();
      let run: Promise<string[]> | undefined;
      try {
        // A run publishes only when older transactions have ended.
        await other`BEGIN`;
        await other`SELECT 1`;
        run = drawnDays.build('grid-daily', 'test');
        await until(async () => (await db.sql`SELECT 1 FROM grid_daily_days WHERE jsonb_exists(board, 'reserved') AND board->>'reserved' <> 'run'`).length === 1);
        expect(await contentWishes.cancel(id, 'ann')).toMatchObject({ status: 'cancelled' });
      } finally {
        await other`ROLLBACK`;
        other.release();
      }
      expect(await run).toEqual([]);
      expect(await left()).toEqual({ boards: ['plain'], days: [], states: ['cancelled'] });
    });

    it('published first: the cancel waits for the run, says so and changes nothing', async () => {
      const id = await held();
      const other = await db.sql.reserve();
      let run: Promise<string[]> | undefined;
      let cancel: Promise<unknown> | undefined;
      try {
        // Stops the run after it published the board and before that is final. Outside a transaction, or the run would wait for it earlier.
        await other`SELECT pg_advisory_lock(hashtext('harness_answer_adds'))`;
        run = drawnDays.build('grid-daily', 'test');
        await until(async () => (await waiting()) === 1);
        cancel = contentWishes.cancel(id, 'ann').then(() => 'cancelled', (err: Error) => err.message);
        await until(async () => (await waiting()) === 2);
      } finally {
        await other`SELECT pg_advisory_unlock(hashtext('harness_answer_adds'))`;
        other.release();
      }
      expect(await cancel).toBe('It has just gone into the game, so it cannot be cancelled any more.');
      expect(await run).toEqual([day(2)]);
      expect(await left()).toEqual({ boards: ['plain', 'held'], days: [day(2)], states: ['open'] });
      expect(await askedFor(id)).toMatchObject({ status: 'done', ready: 1, days: [day(2)] });
    });
  });

  it('asks the planner for footballers who fit, one plan at a time, again for the rest, and gives up in the end', async () => {
    await expect(contentWishes.create({ game: 'pistas', market: 'tr', amount: 10, difficulty: 'mixed' }, 'ann')).rejects.toThrow('Say in a few words');
    const { id } = await contentWishes.create({ game: 'pistas', market: 'tr', amount: 10, about: 'Goalkeepers of the moon', difficulty: 'mixed' }, 'ann');
    const plans = () => db.sql<Array<{ id: string; input: { focus: string; want: object; wish: string }; status: string }>>`SELECT id, input, status FROM harness.jobs WHERE kind = 'round_plan' ORDER BY created_at, id`;
    await until(async () => (await plans()).length === 1);
    const [first] = await plans();
    expect(first!.input).toMatchObject({ focus: 'For players in Turkey: Goalkeepers of the moon', want: { easy: 3, medium: 4, hard: 3 }, wish: id });
    expect(await dayBuilder.orderWishes()).toBe(0);

    const plan = async (job: string, names: Array<[string, string]>) => {
      for (const [name, status] of names) await db.sql`INSERT INTO harness.day_rounds (game, difficulty, subject, subject_key, hint, plan_job_id, status) VALUES ('pistas', 'easy', ${name}, ${name.toLowerCase()}, '', ${job}, ${status})`;
      await db.sql`UPDATE harness.jobs SET status = 'done', finished_at = now() WHERE id = ${job}`;
    };
    await plan(first!.id, [['Zorbo', 'ready'], ['Quibbo', 'planned'], ['Vlemmo', 'dropped']]);
    expect(await askedFor(id)).toMatchObject({ kind: 'people', status: 'writing', wanted: 10, made: 3, ready: 1, out: 1 });
    // Two are made or on their way: eight are looked for again.
    expect(await dayBuilder.orderWishes()).toBe(8);
    await plan((await plans())[1]!.id, []);
    expect(await dayBuilder.orderWishes()).toBe(8);
    await plan((await plans())[2]!.id, []);
    expect(await dayBuilder.orderWishes()).toBe(0);
    expect((await askedFor(id)).status).toBe('writing');
    await db.sql`UPDATE harness.day_rounds SET status = 'ready' WHERE subject = 'Quibbo'`;
    expect(await askedFor(id)).toMatchObject({ status: 'done', ready: 2 });
  });

  it('lets only an active person ask, and says why a game has nothing to ask for', async () => {
    await expect(contentWishes.create({ game: 'squad-spin', market: 'tr', amount: 5, difficulty: 'mixed' }, 'ann')).rejects.toThrow('prizes are balanced');
    await expect(contentWishes.create({ game: 'pistas', market: 'nowhere', amount: 5, about: 'Goalkeepers', difficulty: 'mixed' }, 'ann')).rejects.toThrow('Country not found');
    member.mockResolvedValue({ kind: 'agent', status: 'active', name: 'Bot' });
    await expect(contentWishes.create({ game: 'pistas', market: null, amount: 5, about: 'Goalkeepers', difficulty: 'mixed' }, 'bot')).rejects.toThrow('Only active team members');
  });

  it('no board of Tic Tac Toe left: as before while the countries have no days of their own, and then that they take them', async () => {
    const wish = () => contentWishes.create({ game: 'grid-daily', market: 'tr', amount: 1, difficulty: 'mixed' }, 'ann');
    const keys = ['local-content.on', 'local-content.game.grid-daily.on', 'local-content.market.tr.on'];
    await expect(wish()).rejects.toThrow('There is nothing about Turkey in this game yet.');
    try {
      for (const key of keys) await set(key, true);
      await expect(wish()).rejects.toThrow('Not enough boards for Turkey: none is left beside its own days.');
    } finally { await db.sql`DELETE FROM harness.policies WHERE key = ANY(${keys}::text[])`; }
    expect([tooFewBoards(1, 'Turkey'), tooFewBoards(4, 'Turkey')]).toEqual(['Not enough boards for Turkey: only 1 is left beside its own days.', 'Not enough boards for Turkey: only 4 are left beside its own days.']);
  });
});
