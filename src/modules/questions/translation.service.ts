import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import type { I18nField, Json } from '../../db/types.js';
import { holdAsRead, questionsRepo, type AsRead } from './questions.repo.js';
import { categoriesRepo } from '../categories/categories.repo.js';
import {
  getTranslationProvider,
  type TranslationInput,
  type TranslationOutput,
} from './translation.provider.js';
import { brokenWords } from './broken-words.js';
import { questionPayloadSchema, type QuestionPayload } from './questions.schemas.js';
import { bankChange } from '../room/content-checks.js';

const BATCH_SIZE = 20; // was 100 — long clue_chain/imposter prompts truncated the JSON response mid-string, failing the whole batch to parse
const TARGET_LOCALE = 'ka';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function parseI18nField(raw: Json | string | null | undefined): I18nField | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as I18nField;
    } catch {
      return null;
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw as I18nField;
  return null;
}

// Agent-generated payloads carry untranslated leaves as `ka: ""`, which fails
// i18nFieldSchema's min(1) — so safeParse returned null for exactly the rows
// the backfill exists to translate, and they were all "skipped". Drop empty
// translation values before validating; a missing key already means "needs
// translation" to the descriptor extraction below.
function stripEmptyTranslations(node: Json): Json {
  if (Array.isArray(node)) return node.map(stripEmptyTranslations) as Json;
  if (node && typeof node === 'object') {
    const out: Record<string, Json> = {};
    for (const [k, v] of Object.entries(node)) {
      if (/^[a-z]{2}$/.test(k) && v === '') continue;
      out[k] = stripEmptyTranslations(v as Json);
    }
    return out as Json;
  }
  return node;
}

/** Pure: `raw` with the texts in one language that `done` has and it lacks (and the answers accepted in it), all else as it is. */
export function withLanguage(raw: Json, done: Json, language: string): Json {
  if (Array.isArray(raw) && Array.isArray(done)) {
    const more = done.length > raw.length && done.every((x) => typeof x === 'string') ? done.slice(raw.length) : [];
    return [...raw.map((x, i) => (done[i] === undefined ? x : withLanguage(x as Json, done[i] as Json, language))), ...more] as Json;
  }
  if (!raw || !done || typeof raw !== 'object' || typeof done !== 'object' || Array.isArray(raw) || Array.isArray(done)) return raw;
  const out: Record<string, Json> = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, withLanguage(v as Json, (done as Record<string, Json>)[k] ?? null, language)]));
  const text = (done as Record<string, Json>)[language];
  if (typeof text === 'string' && typeof out.en === 'string' && !out[language]) out[language] = text;
  return out as Json;
}

function parseQuestionPayload(raw: Json | null): QuestionPayload | null {
  if (typeof raw === 'string') {
    try {
      return parseQuestionPayload(JSON.parse(raw) as Json);
    } catch {
      return null;
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const parsed = questionPayloadSchema.safeParse(stripEmptyTranslations(raw));
  return parsed.success ? parsed.data : null;
}

type TranslationFieldDescriptor =
  | { kind: 'mcq_option'; optionIndex: number }
  | { kind: 'true_false_option'; optionIndex: 0 | 1 }
  | { kind: 'imposter_option'; optionIndex: number }
  | { kind: 'text_input_answer'; answerIndex: number }
  | { kind: 'countdown_prompt' }
  | { kind: 'countdown_display'; groupIndex: number }
  | { kind: 'clue_display_answer' }
  | { kind: 'clue_content'; clueIndex: number }
  | { kind: 'put_prompt' }
  | { kind: 'put_label'; itemIndex: number }
  | { kind: 'put_details'; itemIndex: number }
  | { kind: 'career_path_club'; clubIndex: number }
  | { kind: 'career_path_display_answer' }
  | { kind: 'high_low_stat_label' }
  | { kind: 'high_low_left_name'; matchupIndex: number }
  | { kind: 'high_low_right_name'; matchupIndex: number }
  | { kind: 'football_logic_prompt' }
  | { kind: 'football_logic_display_answer' }
  | { kind: 'football_logic_explanation' };

function normalizeAcceptedAnswer(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function extractTranslatableFields(payload: QuestionPayload | null): {
  texts: string[];
  descriptors: TranslationFieldDescriptor[];
} {
  if (!payload) {
    return { texts: [], descriptors: [] };
  }

  const texts: string[] = [];
  const descriptors: TranslationFieldDescriptor[] = [];

  if (payload.type === 'mcq_single') {
    payload.options.forEach((option, optionIndex) => {
      if (option.text.en && !option.text[TARGET_LOCALE]) {
        texts.push(option.text.en);
        descriptors.push({ kind: 'mcq_option', optionIndex });
      }
    });
    return { texts, descriptors };
  }

  if (payload.type === 'true_false') {
    payload.options.forEach((option, optionIndex) => {
      if (option.text.en && !option.text[TARGET_LOCALE]) {
        texts.push(option.text.en);
        descriptors.push({ kind: 'true_false_option', optionIndex: optionIndex as 0 | 1 });
      }
    });
    return { texts, descriptors };
  }

  if (payload.type === 'imposter_multi_select') {
    payload.options.forEach((option, optionIndex) => {
      if (option.text.en && !option.text[TARGET_LOCALE]) {
        texts.push(option.text.en);
        descriptors.push({ kind: 'imposter_option', optionIndex });
      }
    });
    return { texts, descriptors };
  }

  if (payload.type === 'input_text') {
    payload.accepted_answers.forEach((answer, answerIndex) => {
      if (answer.en && !answer[TARGET_LOCALE]) {
        texts.push(answer.en);
        descriptors.push({ kind: 'text_input_answer', answerIndex });
      }
    });
    return { texts, descriptors };
  }

  if (payload.type === 'countdown_list') {
    if (payload.prompt.en && !payload.prompt[TARGET_LOCALE]) {
      texts.push(payload.prompt.en);
      descriptors.push({ kind: 'countdown_prompt' });
    }
    payload.answer_groups.forEach((group, groupIndex) => {
      if (group.display.en && !group.display[TARGET_LOCALE]) {
        texts.push(group.display.en);
        descriptors.push({ kind: 'countdown_display', groupIndex });
      }
    });
    return { texts, descriptors };
  }

  if (payload.type === 'clue_chain') {
    if (payload.display_answer.en && !payload.display_answer[TARGET_LOCALE]) {
      texts.push(payload.display_answer.en);
      descriptors.push({ kind: 'clue_display_answer' });
    }
    payload.clues.forEach((clue, clueIndex) => {
      if (clue.content.en && !clue.content[TARGET_LOCALE]) {
        texts.push(clue.content.en);
        descriptors.push({ kind: 'clue_content', clueIndex });
      }
    });
    return { texts, descriptors };
  }

  if (payload.type === 'put_in_order') {
    if (payload.prompt.en && !payload.prompt[TARGET_LOCALE]) {
      texts.push(payload.prompt.en);
      descriptors.push({ kind: 'put_prompt' });
    }
    payload.items.forEach((item, itemIndex) => {
      if (item.label.en && !item.label[TARGET_LOCALE]) {
        texts.push(item.label.en);
        descriptors.push({ kind: 'put_label', itemIndex });
      }
      if (item.details?.en && !item.details[TARGET_LOCALE]) {
        texts.push(item.details.en);
        descriptors.push({ kind: 'put_details', itemIndex });
      }
    });
  }

  if (payload.type === 'career_path') {
    payload.clubs.forEach((club, clubIndex) => {
      if (club.en && !club[TARGET_LOCALE]) {
        texts.push(club.en);
        descriptors.push({ kind: 'career_path_club', clubIndex });
      }
    });
    if (payload.display_answer.en && !payload.display_answer[TARGET_LOCALE]) {
      texts.push(payload.display_answer.en);
      descriptors.push({ kind: 'career_path_display_answer' });
    }
    return { texts, descriptors };
  }

  if (payload.type === 'high_low') {
    if (payload.stat_label.en && !payload.stat_label[TARGET_LOCALE]) {
      texts.push(payload.stat_label.en);
      descriptors.push({ kind: 'high_low_stat_label' });
    }
    payload.matchups.forEach((matchup, matchupIndex) => {
      if (matchup.left_name.en && !matchup.left_name[TARGET_LOCALE]) {
        texts.push(matchup.left_name.en);
        descriptors.push({ kind: 'high_low_left_name', matchupIndex });
      }
      if (matchup.right_name.en && !matchup.right_name[TARGET_LOCALE]) {
        texts.push(matchup.right_name.en);
        descriptors.push({ kind: 'high_low_right_name', matchupIndex });
      }
    });
    return { texts, descriptors };
  }

  if (payload.type === 'football_logic') {
    if (payload.prompt?.en && !payload.prompt[TARGET_LOCALE]) {
      texts.push(payload.prompt.en);
      descriptors.push({ kind: 'football_logic_prompt' });
    }
    if (payload.display_answer.en && !payload.display_answer[TARGET_LOCALE]) {
      texts.push(payload.display_answer.en);
      descriptors.push({ kind: 'football_logic_display_answer' });
    }
    if (payload.explanation?.en && !payload.explanation[TARGET_LOCALE]) {
      texts.push(payload.explanation.en);
      descriptors.push({ kind: 'football_logic_explanation' });
    }
  }

  return { texts, descriptors };
}

function payloadNeedsTranslation(payload: QuestionPayload | null): boolean {
  if (!payload) return false;

  if (payload.type === 'mcq_single' || payload.type === 'true_false' || payload.type === 'imposter_multi_select') {
    return payload.options.some((option) => option.text.en && !option.text[TARGET_LOCALE]);
  }

  if (payload.type === 'input_text') {
    return payload.accepted_answers.some((answer) => answer.en && !answer[TARGET_LOCALE]);
  }

  if (payload.type === 'countdown_list') {
    return Boolean(
      (payload.prompt.en && !payload.prompt[TARGET_LOCALE])
      || payload.answer_groups.some((group) => group.display.en && !group.display[TARGET_LOCALE])
    );
  }

  if (payload.type === 'clue_chain') {
    return Boolean(
      (payload.display_answer.en && !payload.display_answer[TARGET_LOCALE])
      || payload.clues.some((clue) => clue.content.en && !clue.content[TARGET_LOCALE])
    );
  }

  if (payload.type === 'put_in_order') {
    return Boolean(
      (payload.prompt.en && !payload.prompt[TARGET_LOCALE])
      || payload.items.some((item) =>
        (item.label.en && !item.label[TARGET_LOCALE]) || (item.details?.en && !item.details[TARGET_LOCALE])
      )
    );
  }

  if (payload.type === 'career_path') {
    return Boolean(
      (payload.display_answer.en && !payload.display_answer[TARGET_LOCALE])
      || payload.clubs.some((club) => club.en && !club[TARGET_LOCALE])
    );
  }

  if (payload.type === 'high_low') {
    return Boolean(
      (payload.stat_label.en && !payload.stat_label[TARGET_LOCALE])
      || payload.matchups.some((matchup) =>
        (matchup.left_name.en && !matchup.left_name[TARGET_LOCALE])
        || (matchup.right_name.en && !matchup.right_name[TARGET_LOCALE])
      )
    );
  }

  if (payload.type === 'football_logic') {
    return Boolean(
      (payload.prompt?.en && !payload.prompt[TARGET_LOCALE])
      || (payload.display_answer.en && !payload.display_answer[TARGET_LOCALE])
      || (payload.explanation?.en && !payload.explanation[TARGET_LOCALE])
    );
  }

  return false;
}

// ─── Service ─────────────────────────────────────────────────────────────────

export const translationService = {
  isConfigured(): boolean {
    return getTranslationProvider().isConfigured();
  },

  /**
   * Translate a list of questions by ID. Skips already-translated ones.
   * Idempotent — safe to call multiple times.
   */
  async translateQuestions(
    questionIds: string[]
  ): Promise<{ translated: number; skipped: number; failed: number }> {
    const provider = getTranslationProvider();
    if (!provider.isConfigured()) {
      logger.warn('Translation skipped: OpenRouter API key not configured');
      return { translated: 0, skipped: questionIds.length, failed: 0 };
    }

    const questionMap = await questionsRepo.getByIds(questionIds);
    let translated = 0;
    let skipped = 0;
    let failed = 0;

    // Filter to questions that need translation
    const pending: Array<{
      id: string;
      prompt: I18nField;
      explanation: I18nField | null;
      payload: QuestionPayload | null;
      raw: Json | null;
      read: AsRead;
      translationDescriptors: TranslationFieldDescriptor[];
    }> = [];

    for (const id of questionIds) {
      const q = questionMap.get(id);
      if (!q) {
        skipped++;
        continue;
      }

      const prompt = parseI18nField(q.prompt);
      const explanation = parseI18nField(q.explanation);
      const payload = parseQuestionPayload(q.payload);

      const needsPrompt = Boolean(prompt?.en && !prompt[TARGET_LOCALE]);
      const needsExplanation = Boolean(explanation?.en && !explanation[TARGET_LOCALE]);
      const needsPayload = payloadNeedsTranslation(payload);

      if (!prompt?.en || (!needsPrompt && !needsExplanation && !needsPayload)) {
        skipped++;
        continue;
      }

      const { descriptors } = extractTranslatableFields(payload);

      pending.push({
        id: q.id,
        prompt,
        explanation,
        payload,
        raw: q.payload,
        read: { questionAt: q.questionAt, payloadAt: q.payloadAt },
        translationDescriptors: descriptors,
      });
    }

    // Process in batches
    for (let i = 0; i < pending.length; i += BATCH_SIZE) {
      const batch = pending.slice(i, i + BATCH_SIZE);

      const inputs: TranslationInput[] = batch.map((q) => {
        const { texts, descriptors } = extractTranslatableFields(q.payload);
        q.translationDescriptors = descriptors;

        return {
          id: q.id,
          prompt: q.prompt.en!,
          options: texts.length > 0 ? texts : undefined,
          explanation: q.explanation?.en || undefined,
        };
      });

      try {
        const translations = await provider.translateQuestions(inputs);

        for (const t of translations) {
          const original = batch.find((q) => q.id === t.id);
          if (!original) continue;

          try {
            const refused = await applyTranslation(original, t);
            if (refused === 'changed') {
              skipped++;
              logger.info({ questionId: t.id }, 'A question changed while it was translated: nothing was stored, the next round translates it as it is now');
            } else if (refused.length === 0) translated++;
            else {
              failed++;
              logger.warn({ questionId: t.id, refused }, 'A Georgian translation with a broken or missing text was not stored');
            }
          } catch (err) {
            logger.error({ questionId: t.id, error: err }, 'Failed to apply translation');
            failed++;
          }
        }
      } catch (err) {
        logger.error({ batchStart: i, batchSize: batch.length, error: err }, 'Translation batch failed');
        failed += batch.length;
      }
    }

    logger.info({ translated, skipped, failed, total: questionIds.length }, 'Question translation completed');
    return { translated, skipped, failed };
  },

  /**
   * Translate categories that have "en" but no "ka".
   */
  async translateCategories(categoryIds: string[]): Promise<number> {
    const provider = getTranslationProvider();
    if (!provider.isConfigured() || categoryIds.length === 0) return 0;

    const categories = await categoriesRepo.listByIds(categoryIds);

    const needsTranslation = categories.filter((c) => {
      const name = parseI18nField(c.name);
      return name?.en && !name[TARGET_LOCALE];
    });

    if (needsTranslation.length === 0) return 0;

    const inputs = needsTranslation.map((c) => {
      const name = parseI18nField(c.name)!;
      return { id: c.id, name: name.en! };
    });

    try {
      const translations = await provider.translateCategories(inputs);
      let count = 0;

      for (const t of translations) {
        const original = needsTranslation.find((c) => c.id === t?.id);
        if (!original) continue;

        const name = parseI18nField(original.name);
        if (!name) continue;

        // The reply crosses a JSON boundary: one entry without a name must not stop the others.
        if (typeof t.name !== 'string' || !t.name.trim()) {
          logger.warn({ categoryId: t.id }, 'A Georgian category name came back empty');
          continue;
        }
        const broken = brokenWords(t.name, TARGET_LOCALE, name.en);
        if (broken.length > 0) {
          logger.warn({ categoryId: t.id, refused: broken }, 'A Georgian category name with a broken word was not stored');
          continue;
        }

        const merged = { ...name, [TARGET_LOCALE]: t.name };
        await sql`
          UPDATE categories SET name = ${sql.json(merged)}, updated_at = NOW() WHERE id = ${t.id}
        `;
        count++;
      }

      logger.info({ count, total: categoryIds.length }, 'Category translation completed');
      return count;
    } catch (err) {
      logger.error({ error: err }, 'Category translation failed');
      return 0;
    }
  },

  /**
   * Fire-and-forget: translate questions + their category after bulk upload.
   */
  async translateInBackground(questionIds: string[], categoryId: string): Promise<void> {
    try {
      await this.translateCategories([categoryId]);
      await this.translateQuestions(questionIds);
    } catch (err) {
      logger.error({ error: err, questionCount: questionIds.length, categoryId }, 'Background translation failed');
    }
  },

  /**
   * Get counts of items needing translation (fast query, no translation).
   */
  // ── Agent-scoped translation (the Agents tab button) ──
  // "Agent-generated" = joined to the agents.tasks row that published it. Only
  // these are touched; the rest of the question bank is left alone.
  async agentUntranslatedIds(): Promise<string[]> {
    const rows = await sql<{ id: string }[]>`
      SELECT DISTINCT q.id
      FROM questions q
      JOIN agents.tasks t ON t.published_question_id = q.id
      LEFT JOIN question_payloads qp ON qp.question_id = q.id
      WHERE q.status IN ('draft', 'published') -- don't waste spend on judge-archived rejects
        AND ((COALESCE(q.prompt->>'en','') <> '' AND COALESCE(q.prompt->>'ka','') = '')
         OR (COALESCE(q.explanation->>'en','') <> '' AND COALESCE(q.explanation->>'ka','') = '')
         OR (qp.payload IS NOT NULL AND jsonb_typeof(qp.payload) = 'object' AND qp.payload::text LIKE '%"ka": ""%'))
    `;
    return rows.map((r) => r.id);
  },

  async getAgentBackfillCounts(): Promise<{ questions: number; categories: number; agentTotal: number }> {
    // Counts the FULL agent translation scope (drafts + published with missing
    // Georgian). Both consumers converge to zero against this: the agents
    // backfill fills missing ka on drafts AND published, and redo-drafts wipes
    // drafts then translates the same union (wiped drafts + untranslated
    // published fill-only) — see translateRedoDrafts.
    const [qr] = await sql<{ n: number }[]>`
      SELECT COUNT(DISTINCT q.id)::int AS n
      FROM questions q
      JOIN agents.tasks t ON t.published_question_id = q.id
      LEFT JOIN question_payloads qp ON qp.question_id = q.id
      WHERE q.status IN ('draft', 'published')
        AND ((COALESCE(q.prompt->>'en','') <> '' AND COALESCE(q.prompt->>'ka','') = '')
         OR (COALESCE(q.explanation->>'en','') <> '' AND COALESCE(q.explanation->>'ka','') = '')
         OR (qp.payload IS NOT NULL AND jsonb_typeof(qp.payload) = 'object' AND qp.payload::text LIKE '%"ka": ""%'))
    `;
    // total a redo-drafts run processes: every draft (wiped + re-translated)
    // plus published rows with missing Georgian (filled only, never wiped)
    const [tr] = await sql<{ n: number }[]>`
      SELECT COUNT(DISTINCT q.id)::int AS n
      FROM questions q
      JOIN agents.tasks t ON t.published_question_id = q.id
      LEFT JOIN question_payloads qp ON qp.question_id = q.id
      WHERE q.status = 'draft'
         OR (q.status = 'published'
             AND ((COALESCE(q.prompt->>'en','') <> '' AND COALESCE(q.prompt->>'ka','') = '')
              OR (COALESCE(q.explanation->>'en','') <> '' AND COALESCE(q.explanation->>'ka','') = '')
              OR (qp.payload IS NOT NULL AND jsonb_typeof(qp.payload) = 'object' AND qp.payload::text LIKE '%"ka": ""%')))
    `;
    return { questions: qr?.n ?? 0, categories: 0, agentTotal: tr?.n ?? 0 };
  },

  async getBackfillCounts(): Promise<{ questions: number; categories: number }> {
    // Counted in SQL — the old version loaded EVERY question row + payload into
    // Node and filtered in JS, which timed out the start endpoint on staging.
    // The payload LIKE matches an untranslated leaf ({"en": ..., "ka": ""}) in
    // jsonb text form; TARGET_LOCALE is 'ka' (hardcoded here for SQL simplicity).
    const [qr] = await sql<{ n: number }[]>`
      SELECT COUNT(DISTINCT q.id)::int AS n
      FROM questions q
      LEFT JOIN question_payloads qp ON qp.question_id = q.id
      WHERE (COALESCE(q.prompt->>'en','') <> '' AND COALESCE(q.prompt->>'ka','') = '')
         OR (COALESCE(q.explanation->>'en','') <> '' AND COALESCE(q.explanation->>'ka','') = '')
         OR (qp.payload IS NOT NULL AND jsonb_typeof(qp.payload) = 'object' AND qp.payload::text LIKE '%"ka": ""%')
    `;
    const [cr] = await sql<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM categories c
      WHERE COALESCE(c.name->>'en','') <> '' AND COALESCE(c.name->>'ka','') = ''
    `;
    return { questions: qr?.n ?? 0, categories: cr?.n ?? 0 };
  },

  /**
   * Backfill: translate ALL questions that have "en" but no "ka".
   */
  // Strip every Georgian value from AGENT-GENERATED drafts so the standard
  // backfill re-translates them from scratch. Scoped by the agents.tasks join —
  // the wider question bank (hand-written Georgian) is untouchable. Published
  // rows are deliberately excluded: wiping them left live questions without
  // Georgian whenever the refill run failed mid-way. Re-translating published
  // content must go through a copy-and-swap flow, never in-place invalidation.
  async clearDraftGeorgian(): Promise<string[]> {
    const wipeKa = (node: unknown): unknown => {
      if (Array.isArray(node)) return node.map(wipeKa);
      if (node && typeof node === 'object') {
        const obj = { ...(node as Record<string, unknown>) };
        if (typeof obj.en === 'string' && 'ka' in obj) obj.ka = '';
        for (const k of Object.keys(obj)) {
          if (k !== 'en' && k !== 'ka') obj[k] = wipeKa(obj[k]);
        }
        return obj;
      }
      return node;
    };

    const rows = await sql<Array<AsRead & { id: string; prompt: Json | null; explanation: Json | null; payload: Json | null; payload_is_string: boolean }>>`
      SELECT DISTINCT ON (q.id) q.id, q.prompt, q.explanation, qp.payload, q.updated_at::text AS "questionAt", qp.updated_at::text AS "payloadAt",
             (qp.payload IS NOT NULL AND jsonb_typeof(qp.payload) = 'string') AS payload_is_string
      FROM questions q
      JOIN agents.tasks t ON t.published_question_id = q.id
      LEFT JOIN question_payloads qp ON qp.question_id = q.id
      WHERE q.status = 'draft'
    `;
    const ids: string[] = [];
    for (const row of rows) {
      const prompt = wipeKa(parseI18nField(row.prompt));
      const explanation = row.explanation ? wipeKa(parseI18nField(row.explanation)) : null;
      let payload = row.payload as unknown;
      if (row.payload_is_string) {
        try { payload = JSON.parse(payload as string); } catch { payload = null; }
      }
      const wiped = payload ? wipeKa(payload) : null;
      // write back in the SAME encoding the row used (some June rows are double-encoded)
      const out = wiped && row.payload_is_string ? JSON.stringify(wiped) : wiped;
      // One statement asks and writes: walking all of them takes a while, and one that was published or corrected meanwhile
      // keeps its Georgian.
      const done = await bankChange((tx) => tx`
        WITH still AS (
          SELECT q.id FROM questions q LEFT JOIN question_payloads p ON p.question_id = q.id
           WHERE q.id = ${row.id} AND q.status = 'draft' AND q.updated_at = ${row.questionAt}::text::timestamptz AND p.updated_at IS NOT DISTINCT FROM ${row.payloadAt}::text::timestamptz
             FOR UPDATE OF q),
        answers AS (
          UPDATE question_payloads p SET payload = ${sql.json(out as Json)} FROM still WHERE p.question_id = still.id AND ${out !== null})
        UPDATE questions q SET prompt = ${sql.json(prompt as Json)}, explanation = ${explanation ? sql.json(explanation as Json) : null}, updated_at = now() FROM still WHERE q.id = still.id RETURNING q.id`);
      if (done.length > 0) ids.push(row.id);
    }
    return ids;
  },

  async backfillAll(): Promise<{
    translated: number;
    skipped: number;
    failed: number;
    categories: number;
  }> {
    const questionRows = await sql<{
      id: string;
      prompt: Json | null;
      explanation: Json | null;
      payload: Json | null;
    }[]>`
      SELECT q.id, q.prompt, q.explanation, qp.payload
      FROM questions q
      LEFT JOIN question_payloads qp ON qp.question_id = q.id
      ORDER BY q.created_at ASC
    `;

    const questionIds = questionRows
      .filter((q) => {
        const prompt = parseI18nField(q.prompt);
        const explanation = parseI18nField(q.explanation);
        const payload = parseQuestionPayload(q.payload);

        return Boolean(
          (prompt?.en && !prompt[TARGET_LOCALE])
          || (explanation?.en && !explanation[TARGET_LOCALE])
          || payloadNeedsTranslation(payload)
        );
      })
      .map((q) => q.id);
    logger.info({ count: questionIds.length }, 'Starting translation backfill');

    const result = await this.translateQuestions(questionIds);

    // Also backfill categories
    const categoryRows = await sql<{ id: string; name: Json | null }[]>`
      SELECT id, name FROM categories
    `;
    const untranslatedCats = categoryRows.filter((c) => {
      const name = parseI18nField(c.name);
      return Boolean(name?.en && !name[TARGET_LOCALE]);
    });

    const catCount = await this.translateCategories(untranslatedCats.map((c) => c.id));

    return { ...result, categories: catCount };
  },
};

// ─── Internal ────────────────────────────────────────────────────────────────

async function applyTranslation(
  original: {
    id: string;
    prompt: I18nField;
    explanation: I18nField | null;
    payload: QuestionPayload | null;
    raw: Json | null;
    read: AsRead;
    translationDescriptors: TranslationFieldDescriptor[];
  },
  translation: TranslationOutput
): Promise<string[] | 'changed'> {
  /** Broken words and missing texts: with one of them nothing of the question is stored, half a language is worse than none. */
  const refused: string[] = [];
  // The provider response crosses a JSON boundary — a malformed reply can put an
  // object where a string belongs, which downstream tooling stringifies into
  // "[object Object]" inside live content. Only plain non-empty strings may land.
  const asTranslatedString = (value: unknown, english = ''): string | null => {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed === 'undefined' || trimmed === 'null' || trimmed === 'NaN') return null;
    if (trimmed.includes('[object Object]')) return null;
    // Left untranslated, it is asked for again; stored, nobody would look at it.
    const broken = brokenWords(trimmed, TARGET_LOCALE, english);
    if (broken.length > 0) { refused.push(...broken); return null; }
    return value;
  };

  const needed = (value: unknown, english: string | undefined, what: string): string | null => {
    const before = refused.length;
    const text = asTranslatedString(value, english);
    if (text === null && refused.length === before) refused.push(`${what} is missing`);
    return text;
  };

  const { prompt, explanation } = original;
  const newPrompt = prompt[TARGET_LOCALE]
    ? prompt
    : { ...prompt, [TARGET_LOCALE]: needed(translation.prompt, prompt.en, 'prompt') ?? undefined };
  const newExplanation = !explanation?.en || explanation[TARGET_LOCALE]
    ? explanation
    : { ...explanation, [TARGET_LOCALE]: needed(translation.explanation, explanation.en, 'explanation') ?? undefined };
  const english = extractTranslatableFields(original.payload).texts;
  const translatedEntries = original.translationDescriptors.flatMap((descriptor, index) => {
    const text = needed(translation.options?.[index], english[index], `text ${index + 1}`);
    return text === null ? [] : [{ descriptor, text }];
  });
  if (refused.length > 0) return refused;

  let newPayload: QuestionPayload | null = original.payload;
  if (original.payload) {
    if (translatedEntries.length > 0) {
      const payload = structuredClone(original.payload) as QuestionPayload;

      for (const entry of translatedEntries) {
        const translated = entry.text;

        switch (entry.descriptor.kind) {
          // Each case below guards on `!field[TARGET_LOCALE]` before writing so
          // an existing target-locale translation is never overwritten — same
          // defensive pattern as the prompt/explanation block above. In normal
          // operation buildTranslationDescriptors only emits descriptors for
          // missing locales, so these guards are a no-op; they protect against
          // concurrent translation runs and future descriptor bugs.
          case 'mcq_option': {
            if (payload.type === 'mcq_single') {
              const option = payload.options[entry.descriptor.optionIndex];
              if (option && !option.text[TARGET_LOCALE]) {
                option.text = { ...option.text, [TARGET_LOCALE]: translated };
              }
            }
            break;
          }
          case 'true_false_option': {
            if (payload.type === 'true_false') {
              const option = payload.options[entry.descriptor.optionIndex];
              if (option && !option.text[TARGET_LOCALE]) {
                option.text = { ...option.text, [TARGET_LOCALE]: translated };
              }
            }
            break;
          }
          case 'imposter_option': {
            if (payload.type === 'imposter_multi_select') {
              const option = payload.options[entry.descriptor.optionIndex];
              if (option && !option.text[TARGET_LOCALE]) {
                option.text = { ...option.text, [TARGET_LOCALE]: translated };
              }
            }
            break;
          }
          case 'text_input_answer': {
            if (payload.type === 'input_text') {
              const answer = payload.accepted_answers[entry.descriptor.answerIndex];
              if (answer && !answer[TARGET_LOCALE]) {
                payload.accepted_answers[entry.descriptor.answerIndex] = {
                  ...answer,
                  [TARGET_LOCALE]: translated,
                };
              }
            }
            break;
          }
          case 'countdown_prompt':
            if (payload.type === 'countdown_list' && !payload.prompt[TARGET_LOCALE]) {
              payload.prompt = { ...payload.prompt, [TARGET_LOCALE]: translated };
            }
            break;
          case 'countdown_display':
            if (payload.type === 'countdown_list') {
              const group = payload.answer_groups[entry.descriptor.groupIndex];
              if (group && !group.display[TARGET_LOCALE]) {
                group.display = { ...group.display, [TARGET_LOCALE]: translated };
                const normalized = normalizeAcceptedAnswer(translated);
                if (
                  normalized
                  && !group.accepted_answers.some((answer) => normalizeAcceptedAnswer(answer) === normalized)
                ) {
                  group.accepted_answers = [...group.accepted_answers, translated];
                }
              }
            }
            break;
          case 'clue_display_answer':
            if (payload.type === 'clue_chain' && !payload.display_answer[TARGET_LOCALE]) {
              payload.display_answer = { ...payload.display_answer, [TARGET_LOCALE]: translated };
              const normalized = normalizeAcceptedAnswer(translated);
              if (
                normalized
                && !payload.accepted_answers.some((answer) => normalizeAcceptedAnswer(answer) === normalized)
              ) {
                payload.accepted_answers = [...payload.accepted_answers, translated];
              }
            }
            break;
          case 'clue_content':
            if (payload.type === 'clue_chain') {
              const clue = payload.clues[entry.descriptor.clueIndex];
              if (clue && !clue.content[TARGET_LOCALE]) {
                clue.content = { ...clue.content, [TARGET_LOCALE]: translated };
              }
            }
            break;
          case 'put_prompt':
            if (payload.type === 'put_in_order' && !payload.prompt[TARGET_LOCALE]) {
              payload.prompt = { ...payload.prompt, [TARGET_LOCALE]: translated };
            }
            break;
          case 'put_label':
            if (payload.type === 'put_in_order') {
              const item = payload.items[entry.descriptor.itemIndex];
              if (item && !item.label[TARGET_LOCALE]) {
                item.label = { ...item.label, [TARGET_LOCALE]: translated };
              }
            }
            break;
          case 'put_details':
            if (payload.type === 'put_in_order') {
              const item = payload.items[entry.descriptor.itemIndex];
              if (item?.details && !item.details[TARGET_LOCALE]) {
                item.details = { ...item.details, [TARGET_LOCALE]: translated };
              }
            }
            break;
          case 'career_path_club':
            if (payload.type === 'career_path') {
              const club = payload.clubs[entry.descriptor.clubIndex];
              if (club && !club[TARGET_LOCALE]) {
                payload.clubs[entry.descriptor.clubIndex] = { ...club, [TARGET_LOCALE]: translated };
              }
            }
            break;
          case 'career_path_display_answer':
            if (payload.type === 'career_path' && !payload.display_answer[TARGET_LOCALE]) {
              payload.display_answer = { ...payload.display_answer, [TARGET_LOCALE]: translated };
              const normalized = normalizeAcceptedAnswer(translated);
              if (
                normalized
                && !payload.accepted_answers.some((answer) => normalizeAcceptedAnswer(answer) === normalized)
              ) {
                payload.accepted_answers = [...payload.accepted_answers, translated];
              }
            }
            break;
          case 'high_low_stat_label':
            if (payload.type === 'high_low' && !payload.stat_label[TARGET_LOCALE]) {
              payload.stat_label = { ...payload.stat_label, [TARGET_LOCALE]: translated };
            }
            break;
          case 'high_low_left_name':
            if (payload.type === 'high_low') {
              const matchup = payload.matchups[entry.descriptor.matchupIndex];
              if (matchup && !matchup.left_name[TARGET_LOCALE]) {
                matchup.left_name = { ...matchup.left_name, [TARGET_LOCALE]: translated };
              }
            }
            break;
          case 'high_low_right_name':
            if (payload.type === 'high_low') {
              const matchup = payload.matchups[entry.descriptor.matchupIndex];
              if (matchup && !matchup.right_name[TARGET_LOCALE]) {
                matchup.right_name = { ...matchup.right_name, [TARGET_LOCALE]: translated };
              }
            }
            break;
          case 'football_logic_prompt':
            if (payload.type === 'football_logic' && payload.prompt && !payload.prompt[TARGET_LOCALE]) {
              payload.prompt = { ...payload.prompt, [TARGET_LOCALE]: translated };
            }
            break;
          case 'football_logic_display_answer':
            if (payload.type === 'football_logic' && !payload.display_answer[TARGET_LOCALE]) {
              payload.display_answer = { ...payload.display_answer, [TARGET_LOCALE]: translated };
              const normalized = normalizeAcceptedAnswer(translated);
              if (
                normalized
                && !payload.accepted_answers.some((answer) => normalizeAcceptedAnswer(answer) === normalized)
              ) {
                payload.accepted_answers = [...payload.accepted_answers, translated];
              }
            }
            break;
          case 'football_logic_explanation':
            if (payload.type === 'football_logic' && payload.explanation && !payload.explanation[TARGET_LOCALE]) {
              payload.explanation = { ...payload.explanation, [TARGET_LOCALE]: translated };
            }
            break;
        }
      }

      newPayload = payload;
    }
  }

  // The translator took a while: what somebody corrected or published meanwhile is not written over. And only the
  // new texts are added to what is stored, which may hold more than the schema here knows.
  const raw = typeof original.raw === 'string' ? JSON.parse(original.raw) as Json : original.raw;
  const stored = await bankChange(async (tx) => {
    if (!(await holdAsRead(tx, original.id, original.read))) return false;
    await tx`UPDATE questions SET prompt = ${sql.json(newPrompt as Json)}, explanation = ${newExplanation ? sql.json(newExplanation as Json) : null}, updated_at = NOW() WHERE id = ${original.id}`;
    if (raw && newPayload && translatedEntries.length > 0) {
      await tx`UPDATE question_payloads SET payload = ${sql.json(withLanguage(raw, newPayload as unknown as Json, TARGET_LOCALE))}, updated_at = NOW() WHERE question_id = ${original.id}`;
    }
    return true;
  });
  return stored ? refused : 'changed';
}
