import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import { ADMIN_DATABASE, testDbOptions } from '../partners/test-db.js';

/**
 * Real PostgreSQL: the Career Path draw over a bank with copies and roads the screen cannot show. On a database created
 * from MIGRATION_TEST_DATABASE_URL and dropped afterwards (only the columns the draw reads); skipped when that is not
 * set. Invented footballers and clubs only.
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));

const admin = process.env.MIGRATION_TEST_DATABASE_URL ? testDbOptions(process.env.MIGRATION_TEST_DATABASE_URL, ADMIN_DATABASE) : null;

const FIXTURE = `
  CREATE TABLE categories (id uuid PRIMARY KEY, is_active boolean NOT NULL, market_only boolean NOT NULL);
  CREATE TABLE featured_categories (category_id uuid NOT NULL);
  CREATE TABLE questions (id uuid PRIMARY KEY, category_id uuid NOT NULL, difficulty text NOT NULL, status text NOT NULL,
    type text NOT NULL, ranked_eligible boolean NOT NULL, visibility text NOT NULL);
  CREATE TABLE question_payloads (question_id uuid PRIMARY KEY, payload jsonb NOT NULL);
  CREATE TABLE room_matches (id uuid PRIMARY KEY, game text NOT NULL, created_at timestamptz NOT NULL);
  CREATE TABLE room_seats (match_id uuid NOT NULL, user_id uuid NOT NULL);
  CREATE TABLE room_match_content (match_id uuid PRIMARY KEY, item_ids text[] NOT NULL);
`;
const letters = (i: number) => String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26));

describe.skipIf(!admin)('the Career Path draw on real Postgres', () => {
  let created: { admin: ReturnType<typeof postgres>; database: string } | null = null;
  let repo: typeof import('../../src/modules/room/room.repo.js').roomRepo;
  let engine: typeof import('../../src/modules/room/games/career-path/career-path.room.js').careerPathRoomEngine;
  const category = randomUUID();
  let clock = Date.parse('2026-01-01T00:00:00Z');

  beforeAll(async () => {
    const database = `career_draw_${randomUUID().replaceAll('-', '')}`;
    const adminSql = postgres({ ...admin!, max: 1, onnotice: () => undefined });
    // CREATE DATABASE copies template1 and fails while another suite is connected to it: retry.
    for (let attempt = 1; ; attempt += 1) {
      try { await adminSql`CREATE DATABASE ${adminSql(database)}`; break; } catch (error) {
        if ((error as { code?: string }).code !== '55006' || attempt >= 10) throw error;
        await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
      }
    }
    created = { admin: adminSql, database };
    db.sql = postgres({ ...admin!, database, max: 2, onnotice: () => undefined });
    await db.sql.unsafe(FIXTURE);
    await db.sql`INSERT INTO categories VALUES (${category}, true, false)`;
    ({ roomRepo: repo } = await import('../../src/modules/room/room.repo.js'));
    ({ careerPathRoomEngine: engine } = await import('../../src/modules/room/games/career-path/career-path.room.js'));
  }, 60_000);
  afterAll(async () => {
    await db.sql?.end();
    if (created) {
      await created.admin`DROP DATABASE ${created.admin(created.database)}`;
      await created.admin.end();
    }
  });
  beforeEach(async () => { await db.sql`TRUNCATE questions, question_payloads, room_matches, room_seats, room_match_content`; });

  const add = async (difficulty: string, name: string, clubs: string[]) => {
    const id = randomUUID();
    await db.sql`INSERT INTO questions VALUES (${id}, ${category}, ${difficulty}, 'published', 'career_path', true, 'public')`;
    await db.sql`INSERT INTO question_payloads VALUES (${id}, ${db.sql.json({
      type: 'career_path', clubs: clubs.map((en) => ({ en })), display_answer: { en: name }, accepted_answers: [name],
    })})`;
    return id;
  };
  const road = (key: string, length = 4) => Array.from({ length }, (_, n) => `Club ${key} ${letters(n)}`);
  /** `count` different footballers per difficulty. */
  const bank = async (count: Record<string, number>) => {
    for (const [difficulty, n] of Object.entries(count)) for (let i = 0; i < n; i += 1) await add(difficulty, `Invento ${difficulty} ${letters(i)}`, road(`${difficulty} ${letters(i)}`));
  };
  const played = async (users: string[], itemIds: string[]) => {
    const id = randomUUID();
    await db.sql`INSERT INTO room_matches VALUES (${id}, 'career_path', ${new Date(clock += 60_000)})`;
    for (const user of users) await db.sql`INSERT INTO room_seats VALUES (${id}, ${user})`;
    await db.sql`INSERT INTO room_match_content VALUES (${id}, ${itemIds})`;
  };
  const deal = async (users: string[]) => {
    const dealt = await engine.deal((wanted) => repo.pickPool('career_path', users, wanted), null, 2);
    return dealt && { ids: dealt.itemIds, names: (dealt.content as { careers: Array<{ answer: { en: string } }> }).careers.map((c) => c.answer.en) };
  };
  const all = (users: string[] = []) => repo.pickPool('career_path', users, { easy: 99, medium: 99, hard: 99 });

  it('copies of a career are one footballer, however the club or the name is spelled, and the easy one is dealt', async () => {
    await add('medium', 'Bruno Invento', ['Alba', 'Brisa', 'Cometa']);
    const easy = await add('easy', 'Bruno Invento', ['Alba', 'FC Brisa', 'Cometa']);
    await add('hard', 'B. Invento', ['ALBA', 'Brisa', 'Cometa']);
    await add('hard', 'Bruno Invento Jr', ['Alba', 'FC Brisa', 'Cometa']);
    const other = await add('hard', 'Dario Nombrado', ['Alba', 'Brisa', 'Duna']);
    expect((await all()).map((r) => r.item_id).sort()).toEqual([easy, other].sort());
  });

  it('spellings join up over several copies; a road too short to show joins nobody', async () => {
    for (const [name, key] of [['Nuno', 'z'], ['Nuno', 'b'], ['N. Uno', 'b'], ['N. Uno', 'a']]) await add('medium', name, road(key));
    for (const name of ['Pavo', 'Quino']) { await add('easy', name, road(`m ${name}`)); await add('easy', name, ['Alba', 'Brisa']); }
    expect((await all()).map((r) => (r.payload as { display_answer: { en: string } }).display_answer.en.replace('N. U', 'Nu')).sort()).toEqual(['Nuno', 'Pavo', 'Quino']);
  });

  it('a footballer met as one copy is met as every copy', async () => {
    const [me, rival] = [randomUUID(), randomUUID()];
    const copy = await add('medium', 'Bruno Invento', ['Alba', 'Brisa', 'Cometa']);
    const dealt = await add('easy', 'Bruno Invento', ['Alba', 'FC Brisa', 'Cometa']);
    const fresh = await add('easy', 'Dario Nombrado', ['Alba', 'Brisa', 'Duna']);
    await played([rival], [copy]);
    for (let i = 0; i < 10; i += 1) expect((await repo.pickPool('career_path', [me, rival], { easy: 1 })).map((r) => r.item_id)).toEqual([fresh]);
    const seen = new Map((await all([me, rival])).map((r) => [r.item_id, r.seen_at]));
    expect(seen.get(dealt)).toEqual(new Date(clock));
    expect(seen.get(fresh)).toBeNull();
  });

  it('roads too short or too long take no place, however often the others were met', async () => {
    const me = randomUUID();
    await bank({ easy: 4, medium: 4, hard: 2 });
    for (const difficulty of ['easy', 'medium', 'hard']) {
      for (let i = 0; i < 9; i += 1) await add(difficulty, `Corto ${difficulty} ${letters(i)}`, road(`corto ${difficulty} ${letters(i)}`, i % 2 ? 2 : 11));
    }
    for (let match = 0; match < 5; match += 1) {
      const dealt = await deal([me]);
      expect(dealt?.names.filter((n) => n.startsWith('Invento'))).toHaveLength(10);
      await played([me], dealt!.ids);
    }
  });

  it('a match always starts: the smallest bank, copies everywhere, two players with long histories of their own', async () => {
    const [me, rival, third] = [randomUUID(), randomUUID(), randomUUID()];
    await bank({ easy: 4, medium: 4, hard: 2 });
    await bank({ easy: 4, medium: 4, hard: 2 });
    for (let match = 0; match < 45; match += 1) {
      const pair = [[me, rival], [me, third], [rival, third]][match % 3];
      const dealt = await deal(pair);
      expect(new Set(dealt?.names).size).toBe(10);
      await played(pair, dealt!.ids);
    }
  });

  it('a match starts when a difficulty has nobody of its own left', async () => {
    const [me, rival] = [randomUUID(), randomUUID()];
    await bank({ easy: 12, hard: 4 });
    for (let i = 0; i < 6; i += 1) await add('medium', `Invento easy ${letters(i)}`, road(`easy ${letters(i)}`));
    for (let match = 0; match < 10; match += 1) {
      const dealt = await deal([me, rival]);
      expect(new Set(dealt?.names).size).toBe(10);
      await played([me, rival], dealt!.ids);
    }
  });

  it.each([{ hard: 10 }, { easy: 1, medium: 1, hard: 8 }])('any ten footballers are a match: %j', async (count) => {
    await bank(count);
    expect(new Set((await deal([]))?.names).size).toBe(10);
  });

  it('a career without an English name or club list neither breaks the draw nor swallows the others', async () => {
    const good = await add('easy', 'Bruno Invento', road('a'));
    const nameless = [await add('easy', 'x', road('b')), await add('easy', 'x', road('c')), await add('easy', ' ', road('e')), await add('easy', ' ', road('f'))];
    await db.sql`UPDATE question_payloads SET payload = payload || '{"display_answer": {"es": "Invento"}}' WHERE question_id = ANY(${nameless.slice(0, 2)}::uuid[])`;
    const odd = await add('easy', 'Dario Nombrado', road('d'));
    for (const clubs of ['null', '"text"', '["a", "b", "c", "d"]', '{}']) {
      await db.sql`UPDATE question_payloads SET payload = jsonb_set(payload, '{clubs}', ${clubs}::text::jsonb) WHERE question_id = ${odd}`;
      expect((await all()).map((r) => r.item_id).sort()).toEqual([good, ...nameless].sort());
    }
  });

  it('a copy too long to show, one of its clubs without English, takes nobody\'s place', async () => {
    const good = await add('medium', 'Bruno Invento', road('a', 10));
    const long = await add('easy', 'Bruno Invento', road('a', 11));
    await db.sql`UPDATE question_payloads SET payload = jsonb_set(payload, '{clubs,10}', '{"es": "Club sin nombre"}') WHERE question_id = ${long}`;
    expect((await all()).map((r) => r.item_id)).toEqual([good]);
  });

  it('with twice the smallest bank, the next match has nobody of the last one', async () => {
    const [me, rival] = [randomUUID(), randomUUID()];
    await bank({ easy: 8, medium: 8, hard: 4 });
    await bank({ easy: 8, medium: 8, hard: 4 });
    let last: string[] = [];
    for (let match = 0; match < 12; match += 1) {
      const dealt = await deal([me, rival]);
      expect(dealt!.names.filter((n) => last.includes(n))).toEqual([]);
      last = dealt!.names;
      await played([me, rival], dealt!.ids);
    }
  });
});
