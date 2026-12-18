import { afterAll, expect, it, vi } from 'vitest';

// A single connection keeps these session-local tables private to this test.
const db = await vi.hoisted(async () => {
  const { default: postgres } = await import('postgres');
  return { sql: postgres(process.env.MIGRATION_TEST_DATABASE_URL ?? 'postgres://localhost:1/unused', { max: 1 }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
afterAll(() => db.sql.end());

it.skipIf(!process.env.MIGRATION_TEST_DATABASE_URL)('draws through images and missing payloads before limiting Money Drop', async () => {
  const { dailyChallengesRepo } = await import('../../src/modules/daily-challenges/daily-challenges.repo.js');
  const sql = db.sql;
  await sql.unsafe(`
    CREATE TEMP TABLE categories (id uuid PRIMARY KEY, name text, is_active boolean, market_only boolean);
    CREATE TEMP TABLE featured_categories (category_id uuid);
    CREATE TEMP TABLE questions (
      id uuid PRIMARY KEY, category_id uuid, difficulty text, prompt text, explanation text, status text,
      visibility text, ranked_eligible boolean, type text
    );
    CREATE TEMP TABLE question_payloads (question_id uuid PRIMARY KEY, payload jsonb);
    INSERT INTO categories SELECT gen_random_uuid(), n::text, n != 3, n = 4 FROM generate_series(1, 5) n;
    INSERT INTO featured_categories SELECT id FROM categories WHERE name = '5';
    INSERT INTO questions
      SELECT gen_random_uuid(), c.id, 'easy', n::text, '', 'published', 'public', true, 'mcq_single'
      FROM categories c CROSS JOIN generate_series(1, 80) n;
    INSERT INTO question_payloads SELECT id, CASE WHEN prompt::int > 3 THEN '{"image":null}' ELSE '{}' END::jsonb
      FROM questions WHERE prompt != '3';
  `);
  const [category] = await sql<{ id: string }[]>`SELECT id FROM categories WHERE name = '1'`;
  const draw = (ids: string[], limit: number) =>
    dailyChallengesRepo.listPublishedQuestionsByTypeAndCategories('mcq_single', ids, { limit, excludeImagePayloads: true });
  expect((await draw([category.id], 2)).map(q => q.prompt).sort()).toEqual(['1', '2']);
  const all = await draw([], 10);
  expect(all.map(q => q.category_name).sort()).toEqual(['1', '1', '2', '2']);
  expect(new Set(all.map(q => q.id)).size).toBe(4);
  expect(await draw([], 1)).toHaveLength(1);

  await sql.unsafe(`
    UPDATE questions SET type = 'true_false';
    UPDATE question_payloads SET payload = '{"options":[{"is_correct":true}]}'
      WHERE question_id IN (SELECT id FROM questions WHERE prompt = '79');
  `);
  const refill = await dailyChallengesRepo.listPublishedQuestionsByTypeAndCategories(
    'true_false', [category.id], { limit: 2, firstOptionCorrect: true },
  );
  expect(refill.map(q => q.prompt)).toEqual(['79']);

  await sql.unsafe("UPDATE questions SET type = 'stat_sniper'");
  const pool = await dailyChallengesRepo.listStatSniperCandidates([category.id]);
  expect(pool).toHaveLength(80);
  const selected = await dailyChallengesRepo.listPublishedQuestionsByTypeAndCategories(
    'stat_sniper', [category.id], { questionIds: [refill[0].id] },
  );
  expect(selected.map(row => row.id)).toEqual([refill[0].id]);
  await sql.unsafe("UPDATE questions SET status = 'draft'");
  expect(await dailyChallengesRepo.listPublishedQuestionsByTypeAndCategories(
    'stat_sniper', [category.id], { questionIds: [refill[0].id] },
  )).toEqual([]);
});
