import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import { ADMIN_DATABASE, testDbOptions } from '../partners/test-db.js';

/**
 * Real PostgreSQL: the practice deal's exclusions run as SQL against the tables they read (a fixture with only the
 * columns the query uses). In CI on a database created from MIGRATION_TEST_DATABASE_URL and dropped afterwards;
 * skipped when that is not set. Invented content only.
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));

const admin = process.env.MIGRATION_TEST_DATABASE_URL ? testDbOptions(process.env.MIGRATION_TEST_DATABASE_URL, ADMIN_DATABASE) : null;

const FIXTURE = `
  CREATE SCHEMA harness;
  CREATE TABLE categories (id uuid PRIMARY KEY, slug text NOT NULL, is_active boolean NOT NULL, campaign_only boolean NOT NULL, market_only boolean NOT NULL);
  CREATE TABLE questions (
    id uuid PRIMARY KEY, category_id uuid NOT NULL, difficulty text NOT NULL, prompt jsonb NOT NULL, status text NOT NULL,
    type text NOT NULL, ranked_eligible boolean NOT NULL, visibility text NOT NULL
  );
  CREATE TABLE question_payloads (question_id uuid PRIMARY KEY, payload jsonb NOT NULL);
  CREATE TABLE wl_questions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), source_question_id uuid);
  CREATE TABLE wl_show_packs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), pack jsonb NOT NULL);
  CREATE TABLE harness.show_packs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), pack jsonb, questions jsonb);
`;

/** A question id in the quarter of the bank practice may deal (first hex digit of md5(id) in 0–3). */
function dealableId(): string {
  for (;;) {
    const id = randomUUID();
    if ('0123'.includes(createHash('md5').update(id).digest('hex')[0])) return id;
  }
}

describe.skipIf(!admin)('practice question exclusions on real Postgres', () => {
  let listPracticeRows: typeof import('../../src/modules/practice-questions/practice-questions.js').listPracticeRows;
  let created: { admin: ReturnType<typeof postgres>; database: string } | null = null;
  const category = randomUUID();
  const ids = { heldById: dealableId(), loadedPrompt: dealableId(), draftPrompt: dealableId(), otherLanguage: dealableId(), control: dealableId() };

  const question = async (id: string, prompt: Record<string, string>) => {
    await db.sql`INSERT INTO questions (id, category_id, difficulty, prompt, status, type, ranked_eligible, visibility)
                 VALUES (${id}, ${category}, 'easy', ${db.sql.json(prompt)}, 'published', 'mcq_single', true, 'public')`;
    await db.sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}, ${db.sql.json({
      options: ['Aurora', 'Brisa', 'Nube', 'Trueno'].map((name, i) => ({ text: { en: name }, is_correct: i === 0 })),
    })})`;
  };

  beforeAll(async () => {
    const database = `practice_q_${randomUUID().replaceAll('-', '')}`;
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
    await db.sql`INSERT INTO categories (id, slug, is_active, campaign_only, market_only) VALUES (${category}, 'invented-bank', true, false, false)`;
    await question(ids.heldById, { en: 'Which invented club won the Lumen Cup?' });
    await question(ids.loadedPrompt, { en: 'Who scored the Vesper derby winner?' });
    await question(ids.draftPrompt, { en: 'Which keeper wore the Quill gloves?' });
    await question(ids.otherLanguage, { en: 'Where does Aurora FC play?', es: '¿Dónde juega el Aurora FC?' });
    await question(ids.control, { en: 'Which invented striker leads the Nube table?' });
    // A loaded show holds one question by its bank id, another only by its text (no id, as single-choice kinds store it).
    await db.sql`INSERT INTO wl_show_packs (pack) VALUES (${db.sql.json({
      rounds: [{ items: [{ source_question_id: ids.heldById, prompt: { en: 'Changed wording' } }, { prompt: { en: '  who scored the  VESPER derby winner? ' } }] }],
    })})`;
    // A show being drafted holds one by text; another only in a second language.
    await db.sql`INSERT INTO harness.show_packs (pack, questions) VALUES (${db.sql.json({ rounds: [] })}, ${db.sql.json([
      { prompt: { en: 'Which keeper wore the Quill gloves?' } },
      { prompt: { ka: 'x', es: '¿dónde juega el aurora fc?' } },
    ])})`;
    ({ listPracticeRows } = await import('../../src/modules/practice-questions/practice-questions.js'));
  });

  afterAll(async () => {
    await db.sql?.end();
    if (created) {
      await created.admin.unsafe(`DROP DATABASE IF EXISTS "${created.database}" WITH (FORCE)`);
      await created.admin.end({ timeout: 2 });
    }
  });

  it('deals only the question no show holds, whether a show holds it by id, by loaded text, by draft text or in another language', async () => {
    const rows = await listPracticeRows('chess');
    expect(rows.map((r) => r.id)).toEqual([ids.control]);
  });
});
