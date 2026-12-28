import { createHash } from 'node:crypto';
import { BadRequestError } from '../../core/errors.js';
import { questionPayloadSchema } from '../questions/questions.schemas.js';
import { readsAs } from '../questions/same-options.js';
import { CAMPAIGN_QUIZ_LOCALES, FULL_COPY_LOCALES, type CampaignLocale, type EditionLocale } from './campaign-quizzes.editions.js';
import type { CampaignQuizQuestionRow } from './campaign-quizzes.repo.js';
import type { CampaignQuizQuestionResponse } from './campaign-quizzes.schemas.js';

export function localizedText(value: unknown, locale = 'en'): string | null {
  if (typeof value === 'string') {
    try {
      return localizedText(JSON.parse(value), locale);
    } catch {
      return value.trim() || null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;

  const field = value as Record<string, unknown>;
  const preferred = field[locale];
  if (typeof preferred === 'string' && preferred.trim()) return preferred.trim();
  const english = field.en;
  if (typeof english === 'string' && english.trim()) return english.trim();
  const fallback = Object.values(field).find(
    (entry): entry is string => typeof entry === 'string' && entry.trim().length > 0,
  );
  return fallback?.trim() ?? null;
}

type ParsedQuestionPayload = ReturnType<typeof questionPayloadSchema.parse>;
type CampaignPayload = Extract<
  ParsedQuestionPayload,
  { type: 'mcq_single' | 'true_false' | 'clue_chain' | 'career_path' }
>;

export function parseCampaignQuestion(row: CampaignQuizQuestionRow): CampaignPayload {
  const parsed = questionPayloadSchema.safeParse(row.payload);
  if (!parsed.success) throw new BadRequestError('Campaign quiz question payload is invalid');
  const payload = parsed.data;
  if (
    payload.type !== 'mcq_single'
    && payload.type !== 'true_false'
    && payload.type !== 'clue_chain'
    && payload.type !== 'career_path'
  ) {
    throw new BadRequestError('Campaign quiz question type is not supported');
  }
  return payload as CampaignPayload;
}

export const CAMPAIGN_QUIZ_QUESTION_LIMIT = 10;
export const CAMPAIGN_QUIZ_DIFFICULTY_LIMITS = { easy: 4, medium: 3, hard: 3 } as const;

/** The round a page serves: 4 easy, 3 medium, 3 hard by set order, topped up from the rest when a level is short. */
export function selectRoundQuestions(
  questions: CampaignQuizQuestionResponse[],
): CampaignQuizQuestionResponse[] {
  const selected = (Object.keys(CAMPAIGN_QUIZ_DIFFICULTY_LIMITS) as Array<
    keyof typeof CAMPAIGN_QUIZ_DIFFICULTY_LIMITS
  >).flatMap((difficulty) =>
    questions
      .filter((question) => question.difficulty === difficulty)
      .slice(0, CAMPAIGN_QUIZ_DIFFICULTY_LIMITS[difficulty]),
  );

  if (selected.length < CAMPAIGN_QUIZ_QUESTION_LIMIT) {
    const selectedIds = new Set(selected.map((question) => question.id));
    selected.push(
      ...questions
        .filter((question) => !selectedIds.has(question.id))
        .slice(0, CAMPAIGN_QUIZ_QUESTION_LIMIT - selected.length),
    );
  }

  return selected
    .sort((left, right) => left.position - right.position)
    .slice(0, CAMPAIGN_QUIZ_QUESTION_LIMIT);
}

function stableHash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function generatedAnswer(payload: CampaignPayload, locale: CampaignLocale = 'en'): string | null {
  if (payload.type !== 'clue_chain' && payload.type !== 'career_path') return null;
  return localizedText(payload.display_answer, locale);
}

// Keep parsing local to this query result. One set can be checked in every
// language while the published text and answer keys stay editable between reads.
// Hub, page and answer requests independently read the same JSONB payloads.
// Only reuse successful payload validation, never visibility, locale checks,
// options or responses. Compare the entire stored value on every read so edits
// take effect even when the row ID and set version have not changed.
const validated = new Map<string, { source: string; payload: CampaignPayload }>();
const MAX_VALIDATED = 768;
const MAX_SOURCE_CHARS = 8_192;
function validatedPayload(row: CampaignQuizQuestionRow): CampaignPayload {
  const source = JSON.stringify(row.payload);
  if (!source || source.length > MAX_SOURCE_CHARS) return parseCampaignQuestion(row);
  const prior = validated.get(row.id);
  if (prior?.source === source) return prior.payload;
  const payload = parseCampaignQuestion(row);
  validated.set(row.id, { source, payload });
  if (validated.size > MAX_VALIDATED) validated.delete(validated.keys().next().value!);
  return payload;
}

function answerPool(rows: CampaignQuizQuestionRow[]) {
  const parsed = new Map<CampaignQuizQuestionRow, CampaignPayload | null>();
  const answers = new Map<CampaignLocale, Array<{ id: string; text: string; reads: string }>>();
  function parse(row: CampaignQuizQuestionRow) {
    if (!parsed.has(row)) {
      try {
        parsed.set(row, validatedPayload(row));
      } catch (error) {
        if (!(error instanceof BadRequestError)) throw error;
        parsed.set(row, null);
      }
    }
    return parsed.get(row) ?? null;
  }
  function choices(row: CampaignQuizQuestionRow, payload: CampaignPayload, locale: CampaignLocale) {
    const correct = generatedAnswer(payload, locale);
    if (!correct) throw new BadRequestError('Campaign quiz question has no display answer');
    let pool = answers.get(locale);
    if (!pool) {
      pool = [];
      for (const other of rows) {
        const candidate = parse(other);
        const value = candidate && generatedAnswer(candidate, locale);
        if (value) pool.push({ id: other.id, text: value, reads: readsAs(value, locale) });
      }
      answers.set(locale, pool);
    }
    const right = readsAs(correct, locale);
    const distractors = new Map<string, string>();
    for (const { text, id, reads } of pool) if (id !== row.id && reads !== right) distractors.set(text, reads);
    if (new Set(distractors.values()).size < 3) throw new BadRequestError('Campaign quiz question needs three answer distractors');
    return { correct, distractors };
  }
  return { parse, choices };
}

type AnswerPool = ReturnType<typeof answerPool>;

function ordered(texts: string[], prefix: string) {
  return texts.map(text => ({ text, key: stableHash(prefix + text) }))
    .sort((a, b) => a.key.localeCompare(b.key))
    .map(({ text }) => text);
}

function optionsFor(row: CampaignQuizQuestionRow, payload: CampaignPayload, locale: CampaignLocale, pool: AnswerPool) {
  const { correct, distractors } = pool.choices(row, payload, locale);
  // Left out only here, after the order is made: the letters of all other questions stay what they were.
  const taken = new Set<string>();
  const selected = ordered([...distractors.keys()], `${row.id}:distractor:`)
    .filter((text) => { const reads = distractors.get(text)!; return !taken.has(reads) && taken.add(reads); }).slice(0, 3);
  return ordered([correct, ...selected], `${row.id}:option:`).map((text, index) => ({
    id: String.fromCharCode(97 + index), text, isCorrect: text === correct,
  }));
}

export function generatedOptions(
  row: CampaignQuizQuestionRow,
  rows: CampaignQuizQuestionRow[],
  locale: CampaignLocale = 'en',
) {
  return optionsFor(row, parseCampaignQuestion(row), locale, answerPool(rows));
}

export function publicQuestionBuilder(rows: CampaignQuizQuestionRow[], locale: CampaignLocale) {
  const pool = answerPool(rows);
  return (row: CampaignQuizQuestionRow) => {
    const payload = pool.parse(row);
    if (!payload) throw new BadRequestError('Campaign quiz question payload is invalid');
    return buildPublicQuestion(row, pool, locale, payload);
  };
}

export function toPublicQuestion(
  row: CampaignQuizQuestionRow,
  rows: CampaignQuizQuestionRow[],
  locale: CampaignLocale = 'en',
): CampaignQuizQuestionResponse {
  return buildPublicQuestion(row, answerPool(rows), locale, parseCampaignQuestion(row));
}

function buildPublicQuestion(
  row: CampaignQuizQuestionRow,
  pool: AnswerPool,
  locale: CampaignLocale,
  payload: CampaignPayload,
): CampaignQuizQuestionResponse {
  const prompt = localizedText(row.prompt, locale);
  if (!prompt) throw new BadRequestError(`Campaign quiz question has no ${locale} prompt`);

  if (payload.type === 'mcq_single' || payload.type === 'true_false') {
    return {
      id: row.id,
      position: row.display_order,
      difficulty: row.difficulty,
      type: payload.type,
      prompt,
      details: [],
      image_url: payload.type === 'mcq_single' ? payload.image?.url ?? null : null,
      options: payload.options.map((option) => ({
        id: option.id,
        text: localizedText(option.text, locale) ?? '',
      })),
    };
  }

  const options = optionsFor(row, payload, locale, pool);
  return {
    id: row.id,
    position: row.display_order,
    difficulty: row.difficulty,
    type: payload.type,
    prompt,
    details:
      payload.type === 'clue_chain'
        ? payload.clues
            .map((clue) => localizedText(clue.content, locale))
            .filter((clue): clue is string => Boolean(clue))
            .filter((clue) => clue !== prompt)
        : payload.clubs
            .map((club) => localizedText(club, locale))
            .filter((club): club is string => Boolean(club)),
    image_url: null,
    options: options.map((option) => ({ id: option.id, text: option.text })),
  };
}

/** A translations map ({en, es, …}), with or without English: every value a string, at least one a locale key. */
const isTextMap = (node: Record<string, unknown>): boolean =>
  CAMPAIGN_QUIZ_LOCALES.some((key) => typeof node[key] === 'string') && Object.values(node).every((entry) => typeof entry === 'string');

/** Every translations map under a JSON value: prompts, options, clues, display answers, explanations. */
function localizedNodes(value: unknown, out: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> {
  if (typeof value === 'string') {
    // Plain option IDs and type names cannot contain translation maps.
    if (!/^\s*(?:\{|\[|")/.test(value)) return out;
    try {
      return localizedNodes(JSON.parse(value), out);
    } catch {
      return out;
    }
  }
  if (Array.isArray(value)) {
    value.forEach((entry) => localizedNodes(entry, out));
  } else if (value && typeof value === 'object') {
    const node = value as Record<string, unknown>;
    if (isTextMap(node)) out.push(node);
    else Object.values(node).forEach((entry) => localizedNodes(entry, out));
  }
  return out;
}

const hasLocale = (node: Record<string, unknown>, locale: CampaignLocale): boolean =>
  typeof node[locale] === 'string' && (node[locale] as string).trim().length > 0;

/** A plain string in a text column, which the page serves as is: English only. */
function isBareText(value: unknown): boolean {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const parsed: unknown = JSON.parse(value);
    return !parsed || typeof parsed !== 'object';
  } catch {
    return true;
  }
}

/** The payload as the page reads it: the parser turns legacy string options into English text maps. */
function servedPayload(row: CampaignQuizQuestionRow): unknown {
  const parsed = questionPayloadSchema.safeParse(row.payload);
  return parsed.success ? parsed.data : row.payload;
}

/** ka and tr count what the page really serves in English; the older editions keep their rule, so their open pages stay open. */
const isStrict = (locale: CampaignLocale) => FULL_COPY_LOCALES.includes(locale as EditionLocale);

/** How many texts of a question have no `locale` slot (what still has to be translated before the edition opens). */
export function missingLocaleSlots(row: CampaignQuizQuestionRow, locale: CampaignLocale): number {
  const strict = isStrict(locale);
  const unfilled = [row.prompt, strict ? servedPayload(row) : row.payload, row.explanation]
    .flatMap((value) => localizedNodes(value))
    .filter((node) => !hasLocale(node, locale)).length;
  return unfilled + (strict && isBareText(row.explanation) ? 1 : 0);
}

/** The reason a question keeps an edition off, or null when it reads fully in `locale`. */
export function questionLocaleProblem(
  row: CampaignQuizQuestionRow,
  rows: CampaignQuizQuestionRow[],
  locale: CampaignLocale,
): 'missing_texts' | 'bare_prompt' | 'does_not_build' | null {
  return prepareQuestion(row, answerPool(rows))?.(locale) ?? null;
}

// Parse and walk each question once per immutable result set. Never retain
// these checks between requests: an editor may have changed a translation.
function prepareQuestion(row: CampaignQuizQuestionRow, pool: AnswerPool) {
  const payload = pool.parse(row);
  if (!payload) return null;
  // A validated MCQ needs a prompt. Generated questions additionally
  // need four distinct answers, but only the served language needs sorting.
  const builds = (locale: CampaignLocale) => {
    if (!localizedText(row.prompt, locale)) return false;
    if (payload.type === 'mcq_single' || payload.type === 'true_false') return true;
    try {
      pool.choices(row, payload, locale);
      return true;
    } catch (error) {
      if (error instanceof BadRequestError) return false;
      throw error;
    }
  };
  if (!builds('en')) return null;
  const prompts = localizedNodes(row.prompt);
  const common = prompts.concat(localizedNodes(row.explanation));
  const bareExplanation = isBareText(row.explanation);
  let strictNodes: Record<string, unknown>[] | undefined;
  let legacyNodes: Record<string, unknown>[] | undefined;
  return (locale: CampaignLocale) => {
    if (prompts.length === 0) return 'bare_prompt' as const;
    const strict = isStrict(locale);
    const texts = strict
      ? (strictNodes ??= common.concat(localizedNodes(payload)))
      : (legacyNodes ??= common.concat(localizedNodes(row.payload)));
    if ((strict && bareExplanation) || texts.some(node => !hasLocale(node, locale))) return 'missing_texts' as const;
    return builds(locale) ? null : 'does_not_build' as const;
  };
}

export function prepareEditionCheck(rows: CampaignQuizQuestionRow[]) {
  const pool = answerPool(rows);
  const checks = rows.map(row => prepareQuestion(row, pool)).filter(check => check !== null);
  return (locale: CampaignLocale) =>
    (!isStrict(locale) || checks.length > 0) && checks.every(check => check(locale) === null);
}

/**
 * True when every servable question of a set reads fully in `locale`. A text without that key would be served in
 * English (localizedText falls back), so one such text keeps the whole edition off, as does a question that builds in
 * English but not in `locale`. A question the page skips as invalid in English is not counted. A bare string prompt (no
 * locale keys) counts as English only. For ka and tr a set with nothing left to play has no edition either.
 */
export function questionsHaveLocale(rows: CampaignQuizQuestionRow[], locale: CampaignLocale): boolean {
  return prepareEditionCheck(rows)(locale);
}

const textMap = (value: unknown): Record<string, unknown> | null => {
  if (typeof value === 'string') {
    try {
      return textMap(JSON.parse(value));
    } catch {
      return null;
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
};

/**
 * A CMS save carries English only. A text whose English did not change keeps its other languages; a changed text
 * drops them, since they translate the old wording (the gated editions then close until it is translated again).
 */
export function withKeptTranslations(existing: unknown, english: string): Record<string, string> {
  const current = textMap(existing);
  if (typeof current?.en !== 'string' || current.en.trim() !== english.trim()) return { en: english };
  const texts = Object.entries(current).filter((entry): entry is [string, string] => typeof entry[1] === 'string');
  return { ...Object.fromEntries(texts), en: english };
}

/** The translated text of option `id` in a stored mcq payload. */
export function existingOptionText(payload: unknown, id: string): unknown {
  const options = (textMap(payload) as { options?: unknown } | null)?.options;
  if (!Array.isArray(options)) return null;
  return (options.find((option) => (option as { id?: unknown } | null)?.id === id) as { text?: unknown } | undefined)?.text ?? null;
}
