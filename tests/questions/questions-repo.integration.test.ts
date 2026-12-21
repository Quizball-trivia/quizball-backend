/**
 * Integration tests for QuestionsRepo.updateWithPayload
 *
 * These tests verify actual JSONB behavior in the database.
 * Requires a running test database (DATABASE_URL in setup.ts).
 *
 * Run with:
 *   npm run docker:start  # Start test database
 *   npx vitest run tests/questions/questions-repo.integration.test.ts
 *
 * These tests are skipped if the database is not available.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { I18nField, Json } from '../../src/db/types.js';
import '../setup.js';

// Dynamically import to avoid connection errors at module load
let sql: typeof import('../../src/db/index.js').sql;
let questionsRepo: typeof import('../../src/modules/questions/questions.repo.js').questionsRepo;

// Test category ID - will be created in beforeAll
let testCategoryId: string;

// Track created question IDs for cleanup
const createdQuestionIds: string[] = [];

// Flag to determine if DB is available
let dbAvailable = false;

// Check DB availability before running tests
beforeAll(async () => {
  try {
    const dbModule = await import('../../src/db/index.js');
    sql = dbModule.sql;
    await sql`SELECT 1`;
    dbAvailable = true;

    const repoModule = await import(
      '../../src/modules/questions/questions.repo.js'
    );
    questionsRepo = repoModule.questionsRepo;
  } catch {
    console.warn(
      '\n⚠️  Skipping integration tests: Database not available.\n' +
        '   Run `npm run docker:start` to start the test database.\n'
    );
  }
});

describe('QuestionsRepo.updateWithPayload Integration Tests', () => {
  beforeAll(async () => {
    if (!dbAvailable) return;

    // Create a test category for our questions
    const [category] = await sql<{ id: string }[]>`
      INSERT INTO categories (name, slug, is_active)
      VALUES (${{ en: 'Test Category' }}::jsonb, ${`test-category-${Date.now()}`}, true)
      RETURNING id
    `;
    testCategoryId = category.id;
  });

  afterAll(async () => {
    if (!dbAvailable) return;

    // Clean up created questions
    if (createdQuestionIds.length > 0) {
      await sql`
        DELETE FROM question_payloads WHERE question_id = ANY(${createdQuestionIds}::uuid[])
      `;
      await sql`
        DELETE FROM questions WHERE id = ANY(${createdQuestionIds}::uuid[])
      `;
    }

    // Clean up test category
    if (testCategoryId) {
      await sql`DELETE FROM categories WHERE id = ${testCategoryId}`;
    }

    // Close database connection
    await sql.end();
  });

  /**
   * Helper to create a test question and track it for cleanup
   */
  async function createTestQuestion(
    prompt: I18nField,
    explanation?: I18nField | null,
    payload?: Json,
    type = 'mcq_single'
  ) {
    const question = await questionsRepo.createWithPayload(
      {
        categoryId: testCategoryId,
        type,
        difficulty: 'easy',
        status: 'draft',
        prompt,
        explanation,
      },
      payload
    );
    createdQuestionIds.push(question.id);
    return question;
  }

  describe('list search behavior', () => {
    it('should search text stored in daily challenge payloads', async () => {
      if (!dbAvailable) return;

      const question = await createTestQuestion(
        { en: 'Daily challenge shell prompt' },
        null,
        {
          type: 'countdown_list',
          prompt: { en: 'Name the Manchester City clean sheet leaders' },
          answer_groups: [
            {
              id: 'ederson',
              display: { en: 'Ederson' },
              accepted_answers: ['Ederson'],
            },
          ],
        },
        'countdown_list'
      );

      const result = await questionsRepo.list(
        { categoryId: testCategoryId, search: 'Ederson' },
        1,
        20
      );

      expect(result.questions.map((item) => item.id)).toContain(question.id);
    });
  });

  /**
   * Helper to read question directly from DB to verify stored JSON
   */
  async function readQuestionFromDb(id: string) {
    const [row] = await sql<
      {
        id: string;
        prompt: Json;
        explanation: Json | null;
      }[]
    >`
      SELECT id, prompt, explanation
      FROM questions
      WHERE id = ${id}
    `;
    return row;
  }

  /**
   * Helper to read payload directly from DB
   */
  async function readPayloadFromDb(questionId: string) {
    const [row] = await sql<{ payload: Json }[]>`
      SELECT payload
      FROM question_payloads
      WHERE question_id = ${questionId}
    `;
    return row?.payload ?? null;
  }

  describe('prompt field JSONB behavior', () => {
    it('should store empty object {} as valid JSONB when prompt is {}', async () => {
      if (!dbAvailable) return;

      // Create question with initial prompt
      const question = await createTestQuestion({ en: 'Initial prompt' });

      // Update with empty object prompt
      const updated = await questionsRepo.updateWithPayload(
        question.id,
        { categoryId: testCategoryId, prompt: {} as I18nField },
        { type: 'mcq_single', options: [] }
      );

      expect(updated).not.toBeNull();

      // Verify DB-stored JSON is empty object
      const dbRow = await readQuestionFromDb(question.id);
      expect(dbRow.prompt).toEqual({});
      expect(JSON.stringify(dbRow.prompt)).toBe('{}');
    });
  });

  describe('explanation field JSONB behavior', () => {
    it('should clear explanation when explicitly set to null', async () => {
      if (!dbAvailable) return;

      const question = await createTestQuestion(
        { en: 'Question' },
        { en: 'Initial explanation' }
      );

      // Verify explanation exists
      let dbRow = await readQuestionFromDb(question.id);
      expect(dbRow.explanation).toEqual({ en: 'Initial explanation' });

      // Update with explicit null
      const updated = await questionsRepo.updateWithPayload(
        question.id,
        { categoryId: testCategoryId, explanation: null },
        { type: 'mcq_single', options: [] }
      );

      expect(updated).not.toBeNull();

      // Verify DB-stored explanation is null
      dbRow = await readQuestionFromDb(question.id);
      expect(dbRow.explanation).toBeNull();
    });

    it('should preserve existing explanation when undefined', async () => {
      if (!dbAvailable) return;

      const originalExplanation = { en: 'Keep this explanation' };
      const question = await createTestQuestion(
        { en: 'Question' },
        originalExplanation
      );

      // Update without explanation field (undefined)
      const updated = await questionsRepo.updateWithPayload(
        question.id,
        { categoryId: testCategoryId, status: 'published' }, // explanation is undefined
        { type: 'mcq_single', options: [] }
      );

      expect(updated).not.toBeNull();

      // Verify DB-stored explanation is preserved
      const dbRow = await readQuestionFromDb(question.id);
      expect(dbRow.explanation).toEqual(originalExplanation);
    });
  });

  describe('payload upsert behavior', () => {
    it('should insert payload when none exists', async () => {
      if (!dbAvailable) return;

      // Create question without payload
      const question = await createTestQuestion({ en: 'No payload question' });

      // Verify no payload exists
      let payload = await readPayloadFromDb(question.id);
      expect(payload).toBeNull();

      // Update with payload
      const newPayload = {
        type: 'mcq_single',
        options: [{ id: 'opt1', text: { en: 'Option 1' }, is_correct: true }],
      };

      await questionsRepo.updateWithPayload(
        question.id,
        { categoryId: testCategoryId },
        newPayload
      );

      // Verify payload was inserted
      payload = await readPayloadFromDb(question.id);
      expect(payload).toEqual(newPayload);
    });
  });

  describe('edge cases', () => {
    it('should update payload without categoryId (normal CMS payload edit)', async () => {
      if (!dbAvailable) return;

      const question = await createTestQuestion(
        { en: 'Keep my category' },
        null,
        { type: 'mcq_single', options: [] }
      );
      const newPayload = { type: 'mcq_single', options: [{ id: 'a', text: { en: 'A' } }] };

      const updated = await questionsRepo.updateWithPayload(
        question.id,
        { status: 'published' },
        newPayload
      );

      expect(updated).not.toBeNull();
      expect(updated!.category_id).toBe(testCategoryId);
      expect(updated!.status).toBe('published');
      expect(await readPayloadFromDb(question.id)).toEqual(newPayload);
    });
  });
});
