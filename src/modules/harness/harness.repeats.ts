import type { sql } from '../../db/index.js';

// Daily repeat counter for HQ: measures how many newly published questions in
// the last 7 days ask a fact the public bank already holds (including across
// categories). Uses the same rare-word IDF similarity as the agents' freshness
// check so HQ sees repeat spikes and raises an alarm before players meet twins.

type Db = typeof sql;

export interface BankQuestion {
  id: string;
  prompt: string;
  answer: string;
  createdAt: Date;
}

export interface RepeatPair {
  questionId: string;
  twinId: string;
  prompt: string;
  twinPrompt: string;
  answer: string;
  score: number;
  createdAt: string;
}

export interface RepeatsSummary {
  windowDays: number;
  checked: number;
  likelyRepeats: number;
  ratePct: number;
  topPairs: RepeatPair[];
}

const DAY = 24 * 3_600_000;
const FILLER = new Set(
  'the and who what which when where whose whom how many much did does was were are has had have for from with his her their that this than into after before'.split(' '),
);

/** Lowercase, strip diacritics, collapse non-alphanumeric to single spaces. */
export function normalizeText(text: string): string {
  return text
    .toLocaleLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Words by first 6 letters; numbers/years stay whole so "2018" never matches "2022". */
function contentWords(text: string): Set<string> {
  return new Set(
    normalizeText(text)
      .split(' ')
      .filter((w) => w.length >= 3 && !FILLER.has(w))
      .map((w) => (/^\d+$/.test(w) ? w : w.slice(0, 6))),
  );
}

/** Extract explicit 4-digit football years (1860-2099) from normalized text. */
function yearsOf(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/\b(18\d\d|19\d\d|20\d\d)\b/g)) out.add(m[1]!);
  return out;
}

/** True when both questions name explicit years and share none (e.g. 2018 final vs 2022 final). */
function hasDisjointYears(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (!a.size || !b.size) return false;
  for (const y of a) if (b.has(y)) return false;
  return true;
}

/** Calibrated against 541 known repeat pairs (min similarity 0.33). */
const SAME_ANSWER_SCORE = 0.35;
const DIFF_ANSWER_SCORE = 0.55;
const TOP_PAIRS = 10;

/**
 * Pure: counts how many questions published in the last `windowDays` repeat an
 * older question in the bank. Uses an inverted index on non-common words so
 * 20,000 bank questions run in milliseconds.
 */
export function countRepeats(all: readonly BankQuestion[], now: Date, windowDays = 7): RepeatsSummary {
  if (!all.length) return { windowDays, checked: 0, likelyRepeats: 0, ratePct: 0, topPairs: [] };
  const cutoff = now.getTime() - windowDays * DAY;

  // Sort oldest first so within-window duplicates always point to the earlier question.
  const ordered = [...all].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  const wordSets = ordered.map((q) => contentWords(`${q.prompt} ${q.answer}`));
  const normAnswers = ordered.map((q) => normalizeText(q.answer));
  const yearSets = ordered.map((q) => yearsOf(q.prompt));

  const docFreq = new Map<string, number>();
  for (const set of wordSets) {
    for (const w of set) docFreq.set(w, (docFreq.get(w) ?? 0) + 1);
  }
  const n = ordered.length;
  const rare = (w: string) => Math.log((n + 1) / (docFreq.get(w) ?? 1));
  const common = Math.max(5, n * 0.1);
  const norms = wordSets.map((set) => Math.sqrt([...set].reduce((acc, w) => acc + rare(w), 0)) || 1);

  // Inverted index built incrementally so each question only compares against earlier ones.
  const posting = new Map<string, number[]>();
  const pairs: RepeatPair[] = [];
  let checked = 0;

  for (let i = 0; i < n; i++) {
    const q = ordered[i]!;
    const set = wordSets[i]!;
    const mine = [...set].filter((w) => (docFreq.get(w) ?? Infinity) <= common);

    if (q.createdAt.getTime() >= cutoff) {
      checked++;
      const shared = new Map<number, number>();
      for (const w of mine) {
        const list = posting.get(w);
        if (!list) continue;
        const weight = rare(w);
        for (const j of list) shared.set(j, (shared.get(j) ?? 0) + weight);
      }

      let bestIdx = -1;
      let bestScore = 0;
      const ans = normAnswers[i]!;
      const denomI = norms[i]!;
      const yrsI = yearSets[i]!;
      for (const [j, num] of shared) {
        if (hasDisjointYears(yrsI, yearSets[j]!)) continue;
        const score = num / (denomI * norms[j]!);
        const sameAns = ans.length > 0 && ans === normAnswers[j];
        const threshold = sameAns ? SAME_ANSWER_SCORE : DIFF_ANSWER_SCORE;
        if (score >= threshold && score > bestScore) {
          bestScore = score;
          bestIdx = j;
        }
      }

      if (bestIdx >= 0) {
        const twin = ordered[bestIdx]!;
        pairs.push({
          questionId: q.id,
          twinId: twin.id,
          prompt: q.prompt.slice(0, 160),
          twinPrompt: twin.prompt.slice(0, 160),
          answer: q.answer.slice(0, 80),
          score: Math.round(bestScore * 100) / 100,
          createdAt: q.createdAt.toISOString(),
        });
      }
    }

    for (const w of mine) {
      let list = posting.get(w);
      if (!list) {
        list = [];
        posting.set(w, list);
      }
      list.push(i);
    }
  }

  pairs.sort((a, b) => b.score - a.score);
  const ratePct = checked > 0 ? Math.round((pairs.length / checked) * 1000) / 10 : 0;
  return {
    windowDays,
    checked,
    likelyRepeats: pairs.length,
    ratePct,
    topPairs: pairs.slice(0, TOP_PAIRS),
  };
}

/** Reads all published public MCQ questions and computes the 7-day repeat rate. */
export async function readBankRepeats(tx: Db, now: Date, windowDays = 7): Promise<RepeatsSummary> {
  const rows = await tx<Array<{ id: string; prompt: string | null; answer: string | null; created_at: Date }>>`
    SELECT q.id::text AS id,
           q.prompt ->> 'en' AS prompt,
           (SELECT opt -> 'text' ->> 'en'
              FROM jsonb_array_elements(qp.payload -> 'options') opt
             WHERE (opt ->> 'is_correct')::boolean IS TRUE
                OR (opt ->> 'isCorrect')::boolean IS TRUE
             LIMIT 1) AS answer,
           q.created_at
      FROM public.questions q
      JOIN public.question_payloads qp ON qp.question_id = q.id
     WHERE q.status = 'published'
       AND q.visibility = 'public'
       AND q.type = 'mcq_single'
       AND q.prompt ->> 'en' IS NOT NULL`;
  const questions: BankQuestion[] = rows
    .filter((r): r is { id: string; prompt: string; answer: string | null; created_at: Date } => typeof r.prompt === 'string' && r.prompt.trim().length > 0)
    .map((r) => ({ id: r.id, prompt: r.prompt, answer: r.answer ?? '', createdAt: new Date(r.created_at) }));
  return countRepeats(questions, now, windowDays);
}
