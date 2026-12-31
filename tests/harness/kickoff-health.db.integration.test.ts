import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import '../setup.js';
import { englishHash } from '../../src/modules/room/content-checks.js';

/**
 * What the question agents are told is missing (20261224210000, 20261225110000, 20261226240200), on real Postgres. Invented questions only.
 *   CONTENT_CARE_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_care
 */
const url = process.env.CONTENT_CARE_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
const sql = postgres(url ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 2, onnotice: () => undefined });

const CATS = ['a', 'b', 'c', 'd'].map((x) => `77777777-7777-4777-8777-77777777${x.repeat(4)}`);
const [FULL, THIN, EMPTY, LATER] = CATS as [string, string, string, string];
const poolId = (id: string) => `zq-${createHash('sha256').update(id).digest('hex').slice(0, 16)}`;

describe.skipIf(!url)('what the question agents are told is missing', () => {
  beforeAll(async () => {
    // The old rule reads two tables this small database does not have.
    await sql`CREATE TABLE IF NOT EXISTS matches (id uuid PRIMARY KEY, mode text, is_dev boolean)`;
    await sql`CREATE TABLE IF NOT EXISTS match_questions (match_id uuid, question_id uuid, category_id uuid, shown_at timestamptz)`;
    for (const file of ['20261224210000_health_follows_kick_off', '20261225110000_kick_off_waiting', '20261226240200_kick_off_by_play', '20261231230000_kick_off_health_exclude_imports', '20261231360000_kick_off_health_reads_less']) {
      await sql.begin((tx) => tx.unsafe(readFileSync(new URL(`../../supabase/migrations/${file}.sql`, import.meta.url), 'utf8')));
    }
  });
  afterAll(async () => { await sql.end(); });
  beforeEach(async () => {
    await sql`DELETE FROM harness.items`; await sql`DELETE FROM harness.briefs`; await sql`DELETE FROM content_checks`; await sql`DELETE FROM content_quality`;
    await sql`DELETE FROM room_pool WHERE game = 'zone_match'`; await sql`DELETE FROM questions WHERE category_id = ANY(${CATS}::uuid[])`;
    await sql`INSERT INTO categories (id, slug, name, is_active) SELECT id::uuid, 'health-' || right(id, 4), '{"en": "Moon"}', true FROM unnest(${CATS}::text[]) id ON CONFLICT DO NOTHING`;
    await sql`INSERT INTO harness.contracts (mode, version, active, body) VALUES ('classic', 901, false, '{"bar": 1}'), ('classic', 900, false, '{}') ON CONFLICT DO NOTHING`;
    await rules(901);
    await sql`DELETE FROM harness.steering`; await sql`DELETE FROM content_pending`; await sql`DELETE FROM harness.country_plays`;
    await openOrders(2);
    await pool(FULL, 6); await pool(THIN, 4); await pool(EMPTY, 1);
    await follow({});
  });
  const follow = (v: Record<string, unknown>) => sql`INSERT INTO harness.policies (key, value)
    SELECT 'classic.kick_off.' || key, value FROM jsonb_each(${sql.json({ on: true, target: 5, per_day: 60, next: [], ...v } as never)}) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
  const openOrders = (n: number) => sql`INSERT INTO harness.policies (key, value) VALUES ('classic.max_open_briefs_per_category', ${sql.json(n)}) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
  const played = (cat: string, market: string, plays: number, daysAgo = 1) => sql`INSERT INTO harness.country_plays (day, market, game, key, plays) VALUES ((now() AT TIME ZONE 'Asia/Tbilisi')::date - ${daysAgo}::int, ${market}, 'zone-match', ${cat}, ${plays})`;
  const order = async () => (await sql<Array<{ category_id: string; shortage: string }>>`SELECT category_id, shortage FROM harness.classic_health(100)`).filter((r) => Number(r.shortage) > 0).map((r) => r.category_id);
  const pool = (cat: string, n: number) => sql`
    INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags)
    SELECT 'zone_match', 'h-' || ${cat}::text || g, 'easy', 'h-' || ${cat}::text || g, jsonb_build_object('category', jsonb_build_object('id', ${cat}::text), 'prompt', jsonb_build_object('en', 'Moon ' || g || ${cat}::text)), ARRAY['mcq'] FROM generate_series(1, ${n}::int) g`;
  const rules = async (version: number) => {
    await sql`UPDATE harness.contracts SET active = false WHERE mode = 'classic'`;
    await sql`UPDATE harness.contracts SET active = true WHERE mode = 'classic' AND version = ${version}`;
  };
  const practice = (id: string) => /^[0-3]/.test(createHash('md5').update(id).digest('hex'));
  const newId = (forPractice = false): string => { let id = randomUUID(); while (practice(id) !== forPractice) id = randomUUID(); return id; };
  const four = (right = [2]) => ({ options: ['Crater', 'Dust', 'Orbit', 'Rover'].map((en, i) => ({ text: { en }, is_correct: right.includes(i) })) });
  async function bank(cat: string, o: { id?: string; eligible?: boolean; payload?: object } = {}): Promise<string> {
    const id = o.id ?? newId();
    await sql`INSERT INTO questions (id, category_id, type, difficulty, status, prompt, ranked_eligible) VALUES (${id}::uuid, ${cat}::uuid, 'mcq_single', 'hard', 'published', '{"en": "Which moon?"}', ${o.eligible ?? true})`;
    await sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}::uuid, ${sql.json((o.payload ?? four()) as never)})`;
    return id;
  }
  const wording = (en: string) => englishHash({ prompt: { en }, options: four().options.map((o) => o.text), correctIndex: 2 });
  const judge = (id: string, verdict: string, read = 'Which moon?') => sql`INSERT INTO content_quality (game, item_id, text_hash, verdict, models) VALUES ('zone_match', ${poolId(id)}, ${wording(read)}, ${verdict}, ARRAY['m'])`;
  const check = (id: string, checker: string, verdict: string) => sql`
    INSERT INTO content_checks (game, item_id, checker, model, content_hash, verdict, how) VALUES ('zone_match', ${poolId(id)}, ${checker}, 'm', repeat('a', 32), ${verdict}, 'known')`;
  const brief = (cat: string, count: number) => sql`INSERT INTO harness.briefs (mode, contract_version, category_id, difficulty, count, reason) VALUES ('classic', 901, ${cat}::uuid, 'easy', ${count}, 'short')`;
  const short = async () => Object.fromEntries([...(await health())].filter(([, r]) => r.short > 0).map(([id, r]) => [id, r.short]));
  const item = (cat: string, o: { version?: number; stage?: string; question?: string | null; ago?: string; scope?: Record<string, unknown> }) => sql`
    INSERT INTO harness.items (mode, contract_version, category_id, difficulty, stage, payload, scope, question_id, created_at)
    VALUES ('classic', ${o.version ?? 901}, ${cat}::uuid, 'medium', ${o.stage ?? 'draft'}, '{}', ${sql.json((o.scope ?? {}) as never)}, ${o.question ?? null}, now() - ${o.ago ?? '3 days'}::interval)`;
  const health = async () => new Map((await sql<Array<{ category_id: string; pool: string; in_pipeline: string; needed: string; shortage: string; pool_hard: string }>>`SELECT * FROM harness.classic_health(100)`)
    .map((r) => [r.category_id, { pool: Number(r.pool), pipe: Number(r.in_pipeline), needed: Number(r.needed), short: Number(r.shortage), hard: Number(r.pool_hard) }]));

  it('off, or never set, answers by the old game as before', async () => {
    await follow({ on: false });
    expect((await health()).size).toBe(0);
    await sql`DELETE FROM harness.policies WHERE key LIKE 'classic.kick%'`;
    expect((await health()).size).toBe(0);
  });

  it('counts what Kick Off has, what is good and waits, and what is being made', async () => {
    const [judged, made, refused, old] = [await bank(THIN), await bank(EMPTY), await bank(EMPTY), await bank(EMPTY)];
    await judge(judged!, 'good');
    await item(EMPTY, { stage: 'live', question: made! });
    // Made well, then turned down by a checker; and one made before the editors' rules.
    await item(EMPTY, { stage: 'live', question: refused! });
    await check(refused!, 'neon', 'ambiguous');
    await item(EMPTY, { version: 900, stage: 'live', question: old! });
    await item(EMPTY, {});
    const h = await health();
    expect(h.get(FULL)).toMatchObject({ pool: 6, needed: 5, short: 0 });
    expect(h.get(THIN)).toMatchObject({ pool: 5, short: 0, hard: 1 });
    expect(h.get(EMPTY)).toMatchObject({ pool: 2, pipe: 1, short: 2 });
    expect(h.has(LATER)).toBe(false);
  });

  it('reads less and says exactly what it said before', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 48; i += 1) {
      const id = await bank(CATS[i % 3]!, { payload: i % 7 === 6 ? { ...four(), image: 'x' } : i % 11 === 10 ? four([1, 2]) : four(), eligible: i % 13 !== 12 });
      ids.push(id);
      if (i % 4 !== 3) await judge(id, i % 5 === 4 ? 'bad' : 'good', i % 6 === 5 ? 'Which old moon?' : 'Which moon?');
      if (i % 3 === 2 || i % 4 === 3) await item(CATS[i % 3]!, { version: i % 8 === 7 ? 900 : 901, stage: 'live', question: id });
      if (i % 9 === 8) await check(id, 'codex', 'ok');
    }
    await follow({ target: 40, next: ['health-dddd'] });
    const all = (db: typeof sql) => db`SELECT * FROM harness.kick_off_health(40, 60, ARRAY['health-dddd'])`.then((r) => r.map((x) => ({ ...x })));
    const now = await all(sql);
    expect(now.reduce((n, r) => n + Number(r.pool), 0)).toBeGreaterThan(11 + 8);
    const undo = readFileSync(new URL('../../supabase/rollbacks/20261231360000_kick_off_health_reads_less_rollback.sql', import.meta.url), 'utf8');
    const old = /CREATE OR REPLACE FUNCTION[\s\S]*?\n\$\$;/.exec(undo)![0];
    expect(old).not.toContain('hopes');
    let before: unknown;
    await sql.begin(async (tx) => { await tx.unsafe(old); before = await all(tx as never); throw new Error('undo'); }).catch((e: Error) => { if (e.message !== 'undo') throw e; });
    expect(before).toEqual(now);
  });

  it('fills a category that should get into Kick Off up to 60, twenty at a time', async () => {
    await follow({ target: 120, per_day: 200, next: ['health-dddd', 'no-such'] });
    const h = await health();
    expect(h.get(LATER)).toMatchObject({ pool: 0, needed: 60, short: 20 });
    expect(h.get(FULL)).toMatchObject({ needed: 120 });
  });

  it('a policy of the wrong kind counts as not set', async () => {
    await follow({ target: 'many', per_day: null, next: 'health-dddd' });
    const h = await health();
    expect(h.get(FULL)).toMatchObject({ needed: 120 });
    expect(h.has(LATER)).toBe(false);
  });

  it('does not count what can never get in', async () => {
    const made = async (id: string) => { await item(EMPTY, { stage: 'live', question: id }); return id; };
    await made(await bank(EMPTY, { id: newId(true) }));
    await made(await bank(EMPTY, { eligible: false }));
    await made(await bank(EMPTY, { payload: { ...four(), image: 'x' } }));
    await judge(await made(await bank(EMPTY)), 'medium');
    await check(await made(await bank(EMPTY)), 'codex', 'unsure');
    expect((await health()).get(EMPTY)).toMatchObject({ pool: 1 });
    // An outside checker's doubt does not: the daily check asks it again. Nor is one it still has to answer for forgotten.
    await check(await made(await bank(EMPTY)), 'neon', 'unsure');
    await sql`UPDATE room_pool SET enabled = false WHERE item_id = ${`h-${THIN}1`}`;
    await sql`INSERT INTO content_pending (game, item_id, content_hash) VALUES ('zone_match', ${`h-${THIN}1`}, 'x')`;
    const h = await health();
    expect(h.get(EMPTY)).toMatchObject({ pool: 2 });
    expect(h.get(THIN)).toMatchObject({ pool: 4 });
  });

  it('does not count one reworded since it was judged, or one that is not four options with one right answer', async () => {
    await judge(await bank(THIN), 'good', 'Which moon was it before?');
    for (const right of [[], [1, 2]]) await judge(await bank(THIN, { payload: four(right) }), 'good');
    await judge(await bank(THIN, { payload: {} }), 'good');
    expect((await health()).get(THIN)).toMatchObject({ pool: 4, short: 1 });
    await judge(await bank(THIN), 'good');
    expect((await health()).get(THIN)).toMatchObject({ pool: 5, short: 0 });
  });

  it('reads a wording as the quality judge’s code does', async () => {
    for (const en of ['Plain', '  Edges \u00a0', 'Quote " and \\ and /', 'Tab\there, line\nthere', 'Cafe\u0301 – ‘São’ 🏆', '']) {
      const options = [en, 'b', 'ç', '4–0'].map((t, i) => ({ text: { en: t }, is_correct: i === 3 }));
      const [row] = await sql<Array<{ h: string }>>`SELECT harness.kick_off_text_hash(${sql.json({ en })}, ${sql.json({ options })}) AS h`;
      expect(row!.h, en).toBe(englishHash({ prompt: { en }, options: options.map((o) => o.text), correctIndex: 3 }));
    }
  });

  it('shares out exactly the number of the day, the emptiest first', async () => {
    await follow({ target: 50, per_day: 30 });
    expect(await short()).toEqual({ [EMPTY]: 20, [THIN]: 10 });
    // Ordered already: added back for the worker, which takes it off again. The rest goes to the next one.
    await brief(EMPTY, 10); await brief(EMPTY, 10);
    expect(await short()).toEqual({ [THIN]: 10 });
    await brief(THIN, 5);
    expect(await short()).toEqual({ [FULL]: 5 });
    for (let i = 0; i < 5; i += 1) await item(FULL, { stage: 'rejected', ago: '0 seconds' });
    expect(await short()).toEqual({});
  });

  it('follows the team: a boosted category first, a held one not at all', async () => {
    await follow({ target: 50, per_day: 20 });
    await sql`INSERT INTO harness.steering (category_id, priority) VALUES (${EMPTY}::uuid, 'hold')`;
    expect(await short()).toEqual({ [THIN]: 20 });
    await sql`INSERT INTO harness.steering (category_id, priority) VALUES (${FULL}::uuid, 'boost')`;
    expect(await short()).toEqual({ [FULL]: 20 });
  });

  it('lets others go first when the questions of a category keep failing', async () => {
    await follow({ target: 50, per_day: 20 });
    for (let i = 0; i < 4; i += 1) await item(EMPTY, { stage: 'rejected', ago: '2 days' });
    expect(await short()).toEqual({ [THIN]: 20 });
  });

  it('counts an order given up as failed, and one that a person called off not', async () => {
    await follow({ target: 50, per_day: 20 });
    await brief(EMPTY, 10);
    await sql`UPDATE harness.briefs SET status = 'cancelled', source = 'request'`;
    expect(await short()).toEqual({ [EMPTY]: 20 });
    await sql`UPDATE harness.briefs SET source = 'health'`;
    expect(await short()).toEqual({ [THIN]: 20 });
  });

  it('puts a category last for a week when most of what it is asked for fails, boosted or not', async () => {
    await follow({ target: 50, per_day: 10 });
    await sql`INSERT INTO harness.steering (category_id, priority) VALUES (${EMPTY}::uuid, 'boost')`;
    for (let i = 0; i < 9; i += 1) await item(EMPTY, { stage: 'rejected' });
    expect(await short()).toEqual({ [EMPTY]: 10 });
    await item(EMPTY, { stage: 'rejected' });
    expect(await short()).toEqual({ [THIN]: 10 });
    // Most of them went well after all.
    for (let i = 0; i < 12; i += 1) await item(EMPTY, { stage: 'live' });
    expect(await short()).toEqual({ [EMPTY]: 10 });
    await sql`UPDATE harness.items SET created_at = now() - interval '8 days'`;
    expect(await short()).toEqual({ [EMPTY]: 10 });
  });

  it('orders first where players wear the questions out, one order each, and what is close to leaving the draft before that', async () => {
    await openOrders(1);
    await follow({ target: 200, per_day: 60 });
    // 100, 60 and 50 questions.
    await sql`DELETE FROM room_pool WHERE game = 'zone_match'`;
    await pool(FULL, 100); await pool(THIN, 60); await pool(EMPTY, 50);
    expect(await order()).toEqual([EMPTY, THIN, FULL]);
    await played(FULL, 'uk', 900); await played(THIN, 'uk', 100); await played(EMPTY, 'uk', 10);
    // Played long ago, or another game's: not counted.
    await played(EMPTY, 'us', 90_000, 40);
    expect(await order()).toEqual([FULL, THIN, EMPTY]);
    expect(await short()).toEqual({ [FULL]: 10, [THIN]: 10, [EMPTY]: 10 });
    // A small country is heard, but does not outweigh the big one.
    await played(EMPTY, 'ge', 100);
    expect(await order()).toEqual([FULL, EMPTY, THIN]);
    await brief(FULL, 10);
    expect(await order()).toEqual([EMPTY, THIN]);
    // One being prepared has nothing yet, and is closed to the other games.
    await sql`UPDATE categories SET is_active = false WHERE id = ${LATER}::uuid`;
    await follow({ target: 200, per_day: 60, next: ['health-dddd'] });
    expect((await order())[0]).toBe(LATER);
    await sql`UPDATE categories SET is_active = true WHERE id = ${LATER}::uuid`;
  });

  it('keeps every fifth place for the emptiest, and shares the plays of the World Cup card among its categories', async () => {
    const more = Array.from({ length: 8 }, (_, i) => `88888888-8888-4888-8888-88888888888${i}`);
    try {
      await openOrders(1);
      await follow({ target: 200, per_day: 200 });
      await sql`DELETE FROM room_pool WHERE game = 'zone_match'`;
      // The first is the card itself, the next three are inside it, the others are cards of their own.
      const slugs = ['world-cup', 'moon-1-world-cup', 'moon-2-world-cup', 'moon-3-world-cup', 'moon-4', 'moon-5', 'moon-6', 'moon-7'];
      await sql`INSERT INTO categories (id, slug, name, is_active) SELECT id::uuid, slug, '{"en": "Moon"}', true FROM unnest(${more}::text[], ${slugs}::text[]) AS x(id, slug)
        ON CONFLICT (slug) DO NOTHING`;
      const ids = (await sql<Array<{ id: string }>>`SELECT c.id::text AS id FROM unnest(${slugs}::text[]) WITH ORDINALITY AS x(slug, n) JOIN categories c ON c.slug = x.slug ORDER BY x.n`).map((r) => r.id);
      const [card, in1, , , ...others] = ids as [string, string, string, string, ...string[]];
      await pool(card, 100); await pool(in1, 46); await pool(ids[2]!, 60); await pool(ids[3]!, 60);
      for (const id of others) await pool(id, 70);
      await played(card, 'uk', 1000);
      for (const [n, id] of others.entries()) await played(id, 'uk', 900 - n);
      const now = await order();
      // 900 plays on 70 questions, then the emptiest at the fifth place; the card has 200 of its 1,000 plays for 100 questions.
      expect(now).toEqual([...others, in1, expect.any(String), expect.any(String), card]);
    } finally {
      await sql`DELETE FROM room_pool WHERE game = 'zone_match'`;
      await sql`DELETE FROM categories WHERE id = ANY(${more}::uuid[])`;
    }
  });

  it('orders nothing while the rules in use would not let a question in', async () => {
    await rules(900);
    await follow({ target: 50 });
    expect(await short()).toEqual({});
    expect((await health()).get(EMPTY)).toMatchObject({ needed: 50, pool: 1 });
  });

  it('gives a new question an id a ranked game may ask, only while it writes for Kick Off', async () => {
    for (let i = 0; i < 60; i += 1) await item(THIN, {});
    const ids = async () => (await sql<Array<{ id: string }>>`SELECT id::text AS id FROM harness.items`).map((r) => r.id);
    expect((await ids()).some(practice)).toBe(false);
    await follow({ on: false });
    for (let i = 0; i < 100; i += 1) await item(THIN, {});
    expect((await ids()).some(practice)).toBe(true);
  });

  it('keeps imports out of daily writing allowance and 7-day maker failure rates while still counting imported stock and in-flight supply', async () => {
    const IMPORT_SCOPE = { kind: 'global', import_origin: { source: 'moon-archive', origin: 'old-bank' } };
    await follow({ target: 50, per_day: 30 });
    const baseline = await short();
    expect(baseline).toEqual({ [EMPTY]: 20, [THIN]: 10 });

    // 25 imported items created today (15 rejected + 10 live/retired in FULL) must NOT consume today's 30-item ordinary allowance
    // and must NOT trigger the 7-day failing-maker penalty on EMPTY.
    for (let i = 0; i < 15; i += 1) {
      await item(EMPTY, { stage: 'rejected', ago: '0 seconds', scope: IMPORT_SCOPE });
    }
    for (let i = 0; i < 10; i += 1) {
      await item(FULL, { stage: 'retired', ago: '0 seconds', scope: IMPORT_SCOPE });
    }
    expect(await short()).toEqual(baseline);

    // Stock (live imported question under bar: 1) and in-flight supply (validated imported item) MUST still count in pool & pipe.
    const liveImp = await bank(EMPTY);
    await item(EMPTY, { stage: 'live', question: liveImp, ago: '0 seconds', scope: IMPORT_SCOPE });
    await item(EMPTY, { stage: 'validated', ago: '0 seconds', scope: IMPORT_SCOPE });
    const after = await health();
    expect(after.get(EMPTY)).toMatchObject({ pool: 2, pipe: 1, short: 20 });
    expect(after.get(THIN)).toMatchObject({ short: 10 });

    // Meanwhile 5 ordinary items created today DO consume today's allowance as before.
    for (let i = 0; i < 5; i += 1) {
      await item(FULL, { stage: 'rejected', ago: '0 seconds', scope: { kind: 'global' } });
    }
    expect(await short()).toEqual({ [EMPTY]: 20, [THIN]: 5 });
  });
});
