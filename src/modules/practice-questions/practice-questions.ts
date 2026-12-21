import { randomInt } from 'node:crypto';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { config } from '../../core/config.js';
import { sql } from '../../db/index.js';
import { AppError, ErrorCode } from '../../core/errors.js';
import { ROOM_LOCALES, type RoomLocale } from '../room/room.types.js';

/**
 * Real questions for the two games played against the computer in the browser: Football Chess and Football Treble.
 * Both judge answers on the device and pay nothing, so a question goes out WITH its answer. That is why a match is
 * dealt from a fixed quarter of the public bank only: however often it is called, this read can never reveal the
 * answers of the other three quarters, which ranked games keep using.
 *
 * Never dealt: anything not published and public (Weekend League's private questions), questions a Weekend League
 * game or show has used or holds (by bank id, or by its prompt text in any language for show kinds that keep no id), the dailies' own categories, campaign and market-only categories, picture questions.
 */
export const PRACTICE_GAMES = ['chess', 'treble'] as const;
export type PracticeGame = (typeof PRACTICE_GAMES)[number];
type Difficulty = 'easy' | 'medium' | 'hard';
type Mix = Record<Difficulty, number>;

/**
 * Chess asks one question a round for 20 rounds, against a 12-second clock. Treble: simulated four-seat games draw up
 * to 29 challenge cards and 21 recruitment questions, and the latter help a player who is short of money, so they are easy.
 */
export const PRACTICE_MIX: Record<PracticeGame, { questions: Mix; scouting: Mix }> = {
  chess: { questions: { easy: 10, medium: 10, hard: 4 }, scouting: { easy: 0, medium: 0, hard: 0 } },
  treble: { questions: { easy: 16, medium: 14, hard: 6 }, scouting: { easy: 24, medium: 0, hard: 0 } },
};
/** Extra rows per difficulty, so one malformed question never shortens a match. */
const SPARE = 8;

export const practiceQuestionsQuerySchema = z.object({ game: z.enum(PRACTICE_GAMES), lang: z.enum(ROOM_LOCALES) }).strict();

export interface PracticeQuestion { id: string; difficulty: Difficulty; prompt: string; options: string[]; answer: number }
export interface PracticeRow { id: string; difficulty: Difficulty; prompt: unknown; payload: unknown }

const parse = (value: unknown): unknown => {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
};
const textIn = (value: unknown, lang: RoomLocale): string | null => {
  const text = (parse(value) as Record<string, unknown> | null)?.[lang];
  return typeof text === 'string' && text.trim() ? text.trim() : null;
};

/** One language for the whole question, never a mix: null unless the prompt and all four different options exist in it. */
function inLanguage(row: PracticeRow, lang: RoomLocale, random: (n: number) => number): PracticeQuestion | null {
  const payload = parse(row.payload) as { options?: unknown; image?: unknown } | null;
  const prompt = textIn(row.prompt, lang);
  if (!prompt || !payload || payload.image != null || !Array.isArray(payload.options) || payload.options.length !== 4) return null;
  const options = payload.options.map((o: { text?: unknown; is_correct?: unknown } | null) => ({ text: textIn(o?.text, lang), ok: o?.is_correct === true }));
  if (options.some((o) => o.text === null) || options.filter((o) => o.ok).length !== 1) return null;
  if (new Set(options.map((o) => o.text!.toLocaleLowerCase())).size !== options.length) return null;
  for (let i = options.length - 1; i > 0; i -= 1) {
    const j = random(i + 1);
    [options[i], options[j]] = [options[j], options[i]];
  }
  return { id: row.id, difficulty: row.difficulty, prompt, options: options.map((o) => o.text!), answer: options.findIndex((o) => o.ok) };
}

/** The player's language, or the whole question in English. */
export const toPracticeQuestion = (row: PracticeRow, lang: RoomLocale, random: (n: number) => number = randomInt): PracticeQuestion | null =>
  inLanguage(row, lang, random) ?? (lang === 'en' ? null : inLanguage(row, 'en', random));

/** Fills a mix from the rows, using each question (and each prompt) once; null when the bank is short. */
export function dealPracticeSet(rows: PracticeRow[], game: PracticeGame, lang: RoomLocale, random: (n: number) => number = randomInt) {
  const usedIds = new Set<string>();
  const usedPrompts = new Set<string>();
  const take = (mix: Mix): PracticeQuestion[] | null => {
    const out: PracticeQuestion[] = [];
    for (const difficulty of ['easy', 'medium', 'hard'] as const) {
      let left = mix[difficulty];
      for (const row of rows) {
        if (left === 0) break;
        if (row.difficulty !== difficulty || usedIds.has(row.id)) continue;
        const question = toPracticeQuestion(row, lang, random);
        if (!question || usedPrompts.has(question.prompt)) continue;
        usedIds.add(row.id);
        usedPrompts.add(question.prompt);
        out.push(question);
        left -= 1;
      }
      if (left > 0) return null;
    }
    return out;
  };
  const questions = take(PRACTICE_MIX[game].questions);
  const scouting = questions && take(PRACTICE_MIX[game].scouting);
  return questions && scouting ? { questions, scouting } : null;
}

/** Show drafts (harness.show_packs) exist where the HQ migrations ran; elsewhere only the loaded packs are read. */
let draftsTable: Promise<boolean> | null = null;
export const hasShowDrafts = (): Promise<boolean> => (draftsTable ??= sql<Array<{ ok: boolean }>>`SELECT to_regclass('harness.show_packs') IS NOT NULL AS ok`
  .then(([row]) => row?.ok === true, (error: unknown) => { draftsTable = null; throw error; }));

/** Every pack a show holds or is drafting, loaded or not (a question copied into a show keeps no bank id for most kinds). */
export const showPacksSql = (drafts: boolean) => (drafts
  ? sql`SELECT pack AS doc FROM wl_show_packs UNION ALL SELECT pack FROM harness.show_packs UNION ALL SELECT questions FROM harness.show_packs`
  : sql`SELECT pack AS doc FROM wl_show_packs`);

export async function listPracticeRows(game: PracticeGame): Promise<PracticeRow[]> {
  const { questions, scouting } = PRACTICE_MIX[game];
  const want = (d: Difficulty) => questions[d] + scouting[d] + SPARE;
  const packs = showPacksSql(await hasShowDrafts());
  return sql<PracticeRow[]>`
    WITH packs AS (${packs}),
    show_questions AS (
      SELECT DISTINCT held.value #>> '{}' AS id
      FROM packs, jsonb_path_query(packs.doc, '$.**.source_question_id') AS held(value)
    ),
    -- Every prompt text a show holds (any language), compared case- and space-insensitively with the bank's prompts.
    show_prompts AS (
      SELECT DISTINCT lower(regexp_replace(btrim(held.value #>> '{}'), '[[:space:]]+', ' ', 'g')) AS text
      FROM packs, jsonb_path_query(packs.doc, 'strict $.**.prompt.*') AS held(value)
      WHERE jsonb_typeof(held.value) = 'string'
    ),
    eligible AS (
      SELECT q.id, q.difficulty, row_number() OVER (PARTITION BY q.difficulty ORDER BY random()) AS place
      FROM questions q
      -- Picture questions leave before the sample is drawn, so they never take a place in it.
      JOIN question_payloads qp ON qp.question_id = q.id AND NOT (qp.payload ? 'image')
      JOIN categories c ON c.id = q.category_id AND c.is_active AND NOT c.campaign_only AND NOT c.market_only
        AND c.slug NOT LIKE 'daily-challenges%'
      WHERE q.status = 'published'
        AND q.type = 'mcq_single'
        AND q.ranked_eligible = true
        AND q.visibility = 'public'
        -- The quarter of the bank practice may show: 4 of the 16 first digits of md5(id), fixed per question.
        AND left(md5(q.id::text), 1) IN ('0', '1', '2', '3')
        AND NOT EXISTS (SELECT 1 FROM wl_questions w WHERE w.source_question_id = q.id)
        AND NOT EXISTS (SELECT 1 FROM show_questions s WHERE s.id = q.id::text)
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_each_text(CASE WHEN jsonb_typeof(q.prompt) = 'object' THEN q.prompt ELSE '{}'::jsonb END) AS p(locale, text)
          JOIN show_prompts sp ON sp.text = lower(regexp_replace(btrim(p.text), '[[:space:]]+', ' ', 'g'))
        )
    )
    SELECT q.id, q.difficulty, q.prompt, qp.payload
    FROM eligible e
    JOIN questions q ON q.id = e.id
    JOIN question_payloads qp ON qp.question_id = q.id AND NOT (qp.payload ? 'image')
    WHERE e.place <= CASE e.difficulty WHEN 'easy' THEN ${want('easy')}::int WHEN 'medium' THEN ${want('medium')}::int ELSE ${want('hard')}::int END
    ORDER BY e.place
  `;
}

export const practiceQuestionsController = {
  async deal(req: Request, res: Response): Promise<void> {
    const { game, lang } = req.validated.query as z.infer<typeof practiceQuestionsQuerySchema>;
    if (game === 'chess' && !config.SEASON3_FOOTBALL_CHESS_ENABLED) throw new AppError('Football Chess is off', 404, ErrorCode.FEATURE_DISABLED);
    const set = dealPracticeSet(await listPracticeRows(game), game, lang);
    if (!set) throw new AppError('Not enough questions for a match', 503, ErrorCode.EXTERNAL_SERVICE_ERROR);
    res.setHeader('Cache-Control', 'no-store');
    res.json(set);
  },
};
