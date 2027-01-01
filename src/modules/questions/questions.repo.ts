import { sql } from '../../db/index.js';
import type { Question, QuestionWithPayload, I18nField, Json } from '../../db/types.js';
import { logger } from '../../core/logger.js';
import { ConflictError } from '../../core/errors.js';
import { bankChange } from '../room/content-checks.js';

/**
 * Allowed locales for SQL query construction.
 * SECURITY: Only these pre-defined SQL fragments can be used in queries.
 * This prevents SQL injection when using sql.unsafe() with locale-based accessors.
 */
const ALLOWED_LOCALES = ['en', 'ka', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'] as const;
type AllowedLocale = typeof ALLOWED_LOCALES[number];

const LOCALE_PROMPT_ACCESSORS: Record<AllowedLocale, string> = {
  en: `q.prompt->>'en'`,
  ka: `q.prompt->>'ka'`,
  es: `q.prompt->>'es'`,
  tr: `q.prompt->>'tr'`,
  // Russian, Portuguese, German, French, Greek, Italian and Indonesian prompts are optional: a question without one is compared by its English prompt.
  ru: `COALESCE(NULLIF(btrim(q.prompt->>'ru'), ''), q.prompt->>'en')`,
  pt: `COALESCE(NULLIF(btrim(q.prompt->>'pt'), ''), q.prompt->>'en')`,
  de: `COALESCE(NULLIF(btrim(q.prompt->>'de'), ''), q.prompt->>'en')`,
  id: `COALESCE(NULLIF(btrim(q.prompt->>'id'), ''), q.prompt->>'en')`,
  ar: `COALESCE(NULLIF(btrim(q.prompt->>'ar'), ''), q.prompt->>'en')`,
  it: `COALESCE(NULLIF(btrim(q.prompt->>'it'), ''), q.prompt->>'en')`,
  fr: `COALESCE(NULLIF(btrim(q.prompt->>'fr'), ''), q.prompt->>'en')`,
  el: `COALESCE(NULLIF(btrim(q.prompt->>'el'), ''), q.prompt->>'en')`,
};

function getLocaleAccessor(locale: string): string {
  if (ALLOWED_LOCALES.includes(locale as AllowedLocale)) {
    return LOCALE_PROMPT_ACCESSORS[locale as AllowedLocale];
  }
  // Default to 'en' for unsupported locales
  logger.warn({ locale }, 'Unsupported locale requested, defaulting to en');
  return LOCALE_PROMPT_ACCESSORS.en;
}

export interface CreateQuestionData {
  categoryId: string;
  type: string;
  difficulty: string;
  status?: string;
  visibility?: 'public' | 'wl_private';
  prompt: I18nField;
  explanation?: I18nField | null;
  payload?: Json;
  createdBy?: string;
}

/** The versions a question and its answers had when they were read, as text: a date read here would lose its last digits. */
export interface AsRead { questionAt: string; payloadAt: string | null }
export type QuestionAsRead = QuestionWithPayload & AsRead;
/** Under the publish lock: holds a question and its answers, and says whether both still are as they were read (a new status is a new version too). */
export async function holdAsRead(tx: typeof sql, id: string, read: AsRead): Promise<boolean> {
  const [q] = await tx<Array<{ same: boolean }>>`SELECT updated_at = ${read.questionAt}::text::timestamptz AS same FROM questions WHERE id = ${id} FOR UPDATE`;
  if (!q?.same) return false;
  const [p] = await tx<Array<{ same: boolean }>>`SELECT updated_at IS NOT DISTINCT FROM ${read.payloadAt}::text::timestamptz AS same FROM question_payloads WHERE question_id = ${id} FOR UPDATE`;
  return p ? p.same : read.payloadAt === null;
}
/** What was checked is what is written over: else nothing is. */
async function onlyAsRead(tx: typeof sql, id: string, read: AsRead | undefined): Promise<void> {
  if (read && !(await holdAsRead(tx, id, read))) throw new ConflictError('It was changed by somebody else in the meantime: load it again');
}

export interface UpdateQuestionData {
  categoryId?: string;
  type?: string;
  difficulty?: string;
  status?: string;
  visibility?: 'public' | 'wl_private';
  prompt?: I18nField;
  explanation?: I18nField | null;
  payload?: Json;
}

export interface ListQuestionsFilter {
  categoryId?: string;
  status?: string;
  rankedEligible?: boolean;
  /** 'public' hides Weekend League competition content and the questions of one country from player reads. */
  visibility?: 'public' | 'wl_private' | 'local';
  difficulty?: string;
  type?: string;
  mcqImage?: 'with' | 'without';
  search?: string;
}

export interface QuestionWithCategory extends Question {
  category_name: I18nField;
}

export interface ListQuestionsResult {
  questions: QuestionWithPayload[];
  total: number;
}

export const questionsRepo = {
  async isCampaignQuizManaged(id: string): Promise<boolean> {
    const [result] = await sql<{ managed: boolean }[]>`
      SELECT EXISTS (
        SELECT 1
        FROM campaign_quiz_manual_questions
        WHERE question_id = ${id}
      ) AS managed
    `;
    return result?.managed ?? false;
  },

  async countCampaignQuizManagedByCategory(categoryId: string): Promise<number> {
    const [result] = await sql<{ count: number }[]>`
      SELECT COUNT(*)::int AS count
      FROM questions question
      JOIN campaign_quiz_manual_questions managed
        ON managed.question_id = question.id
      WHERE question.category_id = ${categoryId}
    `;
    return Number(result?.count) || 0;
  },

  async list(
    filter?: ListQuestionsFilter,
    page = 1,
    limit = 20
  ): Promise<ListQuestionsResult> {
    const offset = (page - 1) * limit;

    // Use tagged template with conditional fragments
    const categoryFilter = filter?.categoryId ? sql`AND q.category_id = ${filter.categoryId}` : sql``;
    const statusFilter = filter?.status ? sql`AND q.status = ${filter.status}` : sql``;
    const rankedEligibleFilter = filter?.rankedEligible !== undefined
      ? sql`AND q.ranked_eligible = ${filter.rankedEligible}`
      : sql``;
    const visibilityFilter = filter?.visibility
      ? sql`AND q.visibility = ${filter.visibility}`
      : sql``;
    const difficultyFilter = filter?.difficulty ? sql`AND q.difficulty = ${filter.difficulty}` : sql``;
    const typeFilter = filter?.type ? sql`AND q.type = ${filter.type}` : sql``;
    const normalizedPayload = sql`
      (
        CASE
          WHEN jsonb_typeof(qp.payload) = 'object' THEN qp.payload
          WHEN jsonb_typeof(qp.payload) = 'string'
            AND (qp.payload #>> '{}') ~ '^\\s*\\{.*\\}\\s*$'
          THEN (qp.payload #>> '{}')::jsonb
          ELSE '{}'::jsonb
        END
      )
    `;
    const mcqHasImageCondition = sql`
      q.type = 'mcq_single'
      AND (${normalizedPayload}) ? 'image'
      AND jsonb_typeof((${normalizedPayload})->'image') = 'object'
      AND COALESCE((${normalizedPayload})->'image'->>'url', '') <> ''
    `;
    const mcqImageFilter = filter?.mcqImage === 'with'
      ? sql`AND ${mcqHasImageCondition}`
      : filter?.mcqImage === 'without'
        ? sql`AND q.type = 'mcq_single' AND NOT (${mcqHasImageCondition})`
        : sql``;
    const searchTerm = filter?.search?.trim();
    // pg_trgm cannot extract a trigram from one- or two-character terms. The
    // HTTP schema normalizes those transient CMS keystrokes away; keep the same
    // guard here for non-HTTP callers so they cannot trigger a full scan.
    const searchPattern = searchTerm && searchTerm.length >= 3 ? `%${searchTerm}%` : null;
    const searchFilter = searchPattern
      ? sql`AND q.id IN (
          SELECT sq.id
          FROM questions sq
          WHERE (
            COALESCE(sq.prompt::text, '') || ' ' ||
            COALESCE(sq.explanation::text, '') || ' ' ||
            COALESCE(sq.type, '')
          ) ILIKE ${searchPattern}

          UNION

          SELECT sqp.question_id
          FROM question_payloads sqp
          WHERE COALESCE(sqp.payload::text, '') ILIKE ${searchPattern}
        )`
      : sql``;

    // Split the page fetch from the total count. A single `COUNT(*) OVER()`
    // query forces Postgres to read + window over the entire filtered set on
    // every request (full scan + payload join), ignoring LIMIT — ~283ms here.
    // The page query alone uses the created_at index and stops at `limit`
    // (~3.5ms); the count runs separately and only joins payloads when a filter
    // actually references them. (chaos load test, 2026-06-09; see scripts/chaos)
    // Search reads payloads inside its indexed subquery; only mcq_image needs
    // the outer count query to join the payload table.
    const filtersTouchPayload = Boolean(filter?.mcqImage);

    const pageQuery = sql<QuestionWithPayload[]>`
      SELECT q.*, qp.payload
      FROM questions q
      LEFT JOIN question_payloads qp ON qp.question_id = q.id
      WHERE 1=1
      ${categoryFilter}
      ${statusFilter}
      ${rankedEligibleFilter}
      ${visibilityFilter}
      ${difficultyFilter}
      ${typeFilter}
      ${mcqImageFilter}
      ${searchFilter}
      ORDER BY q.created_at DESC
      LIMIT ${limit} OFFSET ${offset}
    `;

    const payloadJoin = filtersTouchPayload
      ? sql`LEFT JOIN question_payloads qp ON qp.question_id = q.id`
      : sql``;
    const countQuery = sql<{ total: string }[]>`
      SELECT COUNT(*)::text AS total
      FROM questions q
      ${payloadJoin}
      WHERE 1=1
      ${categoryFilter}
      ${statusFilter}
      ${rankedEligibleFilter}
      ${visibilityFilter}
      ${difficultyFilter}
      ${typeFilter}
      ${mcqImageFilter}
      ${searchFilter}
    `;

    const [questions, countRows] = await Promise.all([pageQuery, countQuery]);
    const total = countRows.length > 0 ? parseInt(countRows[0].total, 10) : 0;

    return { questions, total };
  },

  async getById(id: string): Promise<QuestionAsRead | null> {
    const [question] = await sql<QuestionAsRead[]>`
      SELECT q.*, qp.payload, q.updated_at::text AS "questionAt", qp.updated_at::text AS "payloadAt"
      FROM questions q
      LEFT JOIN question_payloads qp ON qp.question_id = q.id
      WHERE q.id = ${id}
    `;
    return question ?? null;
  },

  /**
   * Batch fetch questions by IDs with payloads.
   * More efficient than calling getById in a loop (avoids N+1 queries).
   * Returns a Map for O(1) lookup by ID (unordered).
   */
  async getByIds(ids: string[]): Promise<Map<string, QuestionAsRead>> {
    if (ids.length === 0) return new Map();

    const results = await sql<QuestionAsRead[]>`
      SELECT q.*, qp.payload, q.updated_at::text AS "questionAt", qp.updated_at::text AS "payloadAt"
      FROM questions q
      LEFT JOIN question_payloads qp ON qp.question_id = q.id
      WHERE q.id = ANY(${sql.array(ids)}::uuid[])
    `;

    // Build Map for O(1) lookup
    return new Map(results.map(q => [q.id, q]));
  },

  async create(data: CreateQuestionData): Promise<Question> {
    const [question] = await sql<Question[]>`
      INSERT INTO questions (category_id, type, difficulty, status, visibility, prompt, explanation, created_by)
      VALUES (
        ${data.categoryId},
        ${data.type},
        ${data.difficulty},
        ${data.status ?? 'draft'},
        ${data.visibility ?? 'public'},
        ${sql.json(data.prompt as unknown as Json)},
        ${data.explanation ? sql.json(data.explanation as unknown as Json) : null},
        ${data.createdBy ?? null}
      )
      RETURNING *
    `;
    return question;
  },

  /**
   * Create question with payload in a single transaction.
   * Prevents orphaned questions if payload creation fails.
   */
  async createWithPayload(
    data: CreateQuestionData,
    payload?: Json
  ): Promise<QuestionWithPayload> {
    return sql.begin(async (transaction) => {
      // postgres.js types TransactionSql via Omit<Sql, …>, which drops the
      // tagged-template call signatures; the runtime object still supports them.
      const tx = transaction as unknown as typeof sql;
      const [question] = await tx<Question[]>`
        INSERT INTO questions (category_id, type, difficulty, status, visibility, prompt, explanation, created_by)
        VALUES (
          ${data.categoryId},
          ${data.type},
          ${data.difficulty},
          ${data.status ?? 'draft'},
          ${data.visibility ?? 'public'},
          ${sql.json(data.prompt as unknown as Json)},
          ${data.explanation ? sql.json(data.explanation as unknown as Json) : null},
          ${data.createdBy ?? null}
        )
        RETURNING *
      `;

      let questionPayload: Json | null = null;
      if (payload) {
        const [payloadRow] = await tx<{ payload: Json }[]>`
          INSERT INTO question_payloads (question_id, payload)
          VALUES (${question.id}, ${sql.json(payload)})
          RETURNING payload
        `;
        questionPayload = payloadRow.payload;
      }

      return { ...question, payload: questionPayload };
    });
  },

  async createPayload(questionId: string, payload: Json): Promise<void> {
    await sql`
      INSERT INTO question_payloads (question_id, payload)
      VALUES (${questionId}, ${sql.json(payload)})
    `;
  },

  /** `read`: written only while the question is as it was read then. */
  async update(id: string, data: UpdateQuestionData, read?: AsRead): Promise<Question | null> {
    const [question] = await bankChange(async (tx) => {
      await onlyAsRead(tx, id, read);
      return tx<Question[]>`
      UPDATE questions
      SET
        ${data.categoryId !== undefined ? tx`category_id = ${data.categoryId},` : tx``}
        type = CASE WHEN ${data.type !== undefined} THEN ${data.type ?? ''} ELSE type END,
        difficulty = CASE WHEN ${data.difficulty !== undefined} THEN ${data.difficulty ?? ''} ELSE difficulty END,
        status = CASE WHEN ${data.status !== undefined} THEN ${data.status ?? ''} ELSE status END,
        visibility = CASE WHEN ${data.visibility !== undefined} THEN ${data.visibility ?? ''} ELSE visibility END,
        prompt = CASE WHEN ${data.prompt !== undefined} THEN ${data.prompt ? sql.json(data.prompt as unknown as Json) : null}::jsonb ELSE prompt END,
        explanation = CASE WHEN ${data.explanation !== undefined} THEN ${data.explanation ? sql.json(data.explanation as unknown as Json) : null}::jsonb ELSE explanation END,
        updated_at = NOW()
      WHERE id = ${id}
      RETURNING *
    `;
    });
    return question ?? null;
  },

  async updatePayload(questionId: string, payload: Json): Promise<void> {
    // Upsert - insert if not exists, update if exists
    await bankChange((tx) => tx`
      INSERT INTO question_payloads (question_id, payload)
      VALUES (${questionId}, ${sql.json(payload)})
      ON CONFLICT (question_id)
      DO UPDATE SET payload = ${sql.json(payload)}, updated_at = NOW()
    `);
  },

  /**
   * Update question with payload in a single transaction.
   * Ensures atomicity - both succeed or both fail.
   * Returns null if question not found.
   */
  async updateWithPayload(
    id: string,
    data: UpdateQuestionData,
    payload: Json,
    read?: AsRead
  ): Promise<QuestionWithPayload | null> {
    return bankChange(async (tx) => {
      await onlyAsRead(tx, id, read);
      // Only bind category_id when provided so an empty-string uuid is never
      // cast (which errors); other columns keep the preserve-when-undefined CASE.
      const categoryIdSet = data.categoryId !== undefined
        ? tx`category_id = ${data.categoryId},`
        : tx``;

      const questionResult = await tx<Question[]>`
        UPDATE questions
        SET
          ${categoryIdSet}
          type = CASE WHEN ${data.type !== undefined} THEN ${data.type ?? ''} ELSE type END,
          difficulty = CASE WHEN ${data.difficulty !== undefined} THEN ${data.difficulty ?? ''} ELSE difficulty END,
          status = CASE WHEN ${data.status !== undefined} THEN ${data.status ?? ''} ELSE status END,
          visibility = CASE WHEN ${data.visibility !== undefined} THEN ${data.visibility ?? ''} ELSE visibility END,
          prompt = CASE WHEN ${data.prompt !== undefined} THEN ${data.prompt ? sql.json(data.prompt as unknown as Json) : null}::jsonb ELSE prompt END,
          explanation = CASE WHEN ${data.explanation !== undefined} THEN ${data.explanation ? sql.json(data.explanation as unknown as Json) : null}::jsonb ELSE explanation END,
          updated_at = NOW()
        WHERE id = ${id}
        RETURNING *
      `;

      if (questionResult.length === 0) {
        return null;
      }

      const question = questionResult[0];

      const payloadResult = await tx<{ payload: Json }[]>`
        INSERT INTO question_payloads (question_id, payload)
        VALUES (${id}, ${sql.json(payload)})
        ON CONFLICT (question_id)
        DO UPDATE SET payload = ${sql.json(payload)}, updated_at = NOW()
        RETURNING payload
      `;

      return { ...question, payload: payloadResult[0].payload };
    });
  },

  async updateStatus(id: string, status: string, read?: AsRead): Promise<Question | null> {
    const [question] = await bankChange(async (tx) => {
      await onlyAsRead(tx, id, read);
      return tx<Question[]>`
      UPDATE questions
      SET status = ${status}, updated_at = NOW()
      WHERE id = ${id}
      RETURNING *
    `;
    });
    return question ?? null;
  },

  async delete(id: string): Promise<boolean> {
    // Payload will be deleted via CASCADE
    const result = await bankChange((tx) => tx`
      DELETE FROM questions WHERE id = ${id}
    `);
    return result.count > 0;
  },

  /**
   * Find questions by an array of prompts (for duplicate checking).
   * Uses normalized prompt comparison (case-insensitive, trimmed).
   * Uses the provided locale key for prompt matching.
   * Returns questions with category information.
   */
  async findByPrompts(prompts: Json[], locale = 'en'): Promise<QuestionWithCategory[]> {
    // Normalize prompts for comparison (lowercase, trim)
    const normalizedPrompts = prompts.map(p => {
      const promptObj = p as I18nField;
      const text = promptObj[locale]?.trim() || (locale === 'ru' || locale === 'pt' || locale === 'de' || locale === 'it' || locale === 'id' || locale === 'ar' || locale === 'fr' || locale === 'el' ? promptObj.en : '') || '';
      return text.toLowerCase().trim();
    }).filter(Boolean);

    if (normalizedPrompts.length === 0) return [];

    logger.debug(
      {
        promptCount: prompts.length,
        normalizedCount: normalizedPrompts.length,
        samplePromptLengths: normalizedPrompts.slice(0, 3).map((p) => p.length),
      },
      'findByPrompts: checking for duplicate prompts'
    );

    // Query database for matching questions with category names
    // Note: Using sql.unsafe for locale because JSON accessor ->> requires literal string, not parameter
    // SECURITY: localeAccessor comes from hardcoded allowlist, not user input
    const localeAccessor = getLocaleAccessor(locale);
    const results = await sql.unsafe<QuestionWithCategory[]>(
      `SELECT
        q.*,
        c.name as category_name
      FROM questions q
      JOIN categories c ON q.category_id = c.id
      WHERE ${localeAccessor} IS NOT NULL
        AND LOWER(TRIM(${localeAccessor})) = ANY($1)`,
      [normalizedPrompts]
    );

    logger.debug(
      {
        resultCount: results.length,
        sampleResults: results.slice(0, 3).map(r => ({
          id: r.id,
          prompt: r.prompt,
        })),
      },
      'findByPrompts: completed'
    );

    return results;
  },

  async exists(id: string): Promise<boolean> {
    const [result] = await sql<{ exists: boolean }[]>`
      SELECT EXISTS(SELECT 1 FROM questions WHERE id = ${id}) as exists
    `;
    return result?.exists ?? false;
  },

  async getByCategoryId(categoryId: string): Promise<Pick<Question, 'id' | 'prompt' | 'type' | 'difficulty'>[]> {
    return sql<Pick<Question, 'id' | 'prompt' | 'type' | 'difficulty'>[]>`
      SELECT id, prompt, type, difficulty FROM questions WHERE category_id = ${categoryId}
      ORDER BY created_at DESC
    `;
  },

  async deleteByCategoryId(categoryId: string): Promise<number> {
    const result = await bankChange((tx) => tx`
      DELETE FROM questions WHERE category_id = ${categoryId}
    `);
    return result.count;
  },

  async archiveByCategoryId(categoryId: string): Promise<number> {
    const result = await bankChange((tx) => tx`
      UPDATE questions
      SET status = 'archived', updated_at = NOW()
      WHERE category_id = ${categoryId}
        AND status <> 'archived'
    `);
    return result.count;
  },

  /**
   * Find duplicate questions using SQL GROUP BY aggregation.
   * More efficient than in-memory processing - scales to 100k+ questions.
   * Groups questions by normalized prompt text (case-insensitive, trimmed).
   * Returns groups with metadata for further processing in service layer.
   * @param filter - Optional filters for category and status
   * @param locale - Locale to check for duplicates (default: 'en')
   */
  async findDuplicateGroups(
    filter?: Pick<ListQuestionsFilter, 'categoryId' | 'status'>,
    locale: string = 'en'
  ): Promise<{
    normalized_prompt: string;
    question_ids: string[];
    category_ids: string[];
    count: number;
  }[]> {
    logger.debug(
      {
        filters: filter,
        locale,
      },
      'findDuplicateGroups: starting SQL-based duplicate detection'
    );

    // SECURITY: localeAccessor comes from hardcoded allowlist
    const localeAccessor = getLocaleAccessor(locale);

    // Build optional filter clauses
    // IMPORTANT: Positional parameter indexing - new filters must:
    //   1. Push values into params array in order
    //   2. Use $${params.length} AFTER pushing to get correct index
    // The sql.unsafe call passes params array, so indices must match clause order.
    const params: string[] = [];
    let categoryClause = '';
    let statusClause = '';

    if (filter?.categoryId) {
      params.push(filter.categoryId);
      categoryClause = `AND q.category_id = $${params.length}`;
    }
    if (filter?.status) {
      params.push(filter.status);
      statusClause = `AND q.status = $${params.length}`;
    }

    const results = await sql.unsafe<{
      normalized_prompt: string;
      question_ids: string[];
      category_ids: string[];
      count: number;
    }[]>(
      `SELECT
        LOWER(TRIM(${localeAccessor})) as normalized_prompt,
        array_agg(q.id ORDER BY q.created_at) as question_ids,
        array_agg(q.category_id ORDER BY q.created_at) as category_ids,
        COUNT(*)::int as count
      FROM questions q
      WHERE ${localeAccessor} IS NOT NULL
        AND TRIM(${localeAccessor}) != ''
        ${categoryClause}
        ${statusClause}
      GROUP BY LOWER(TRIM(${localeAccessor}))
      HAVING COUNT(*) > 1
      ORDER BY COUNT(*) DESC, normalized_prompt`,
      params
    );

    logger.debug(
      {
        groupCount: results.length,
        totalDuplicates: results.reduce((sum, r) => sum + r.count, 0),
        locale,
      },
      'findDuplicateGroups: completed'
    );

    return results;
  },
};
