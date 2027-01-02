import type { sql } from '../../db/index.js';

// Daily repeat counter for HQ: measures how many newly published questions in
// the last 7 days ask a fact the public bank already holds (including across
// categories). Uses prompt-only rare-word IDF similarity plus answer-overlap
// gating so unrelated questions sharing only a player's name as the answer
// (or asking a different fact about the same match) are never false-flagged.

type Db = typeof sql;

export interface BankQuestion {
  id: string;
  prompt: string;
  answer: string;
  createdAt: Date;
  /** Asked on a quiz page only: no game asks it. */
  page?: boolean;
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
  /** The same of the new questions of the quiz pages, beside the whole bank: a number of its own, and no alarm. */
  pages?: { checked: number; likelyRepeats: number; ratePct: number };
}

const DAY = 24 * 3_600_000;
const FILLER = new Set(
  (
    'the and who what which when where whose whom how many much did does was were are has had have ' +
    'for from with his her their that this than into after before ' +
    'football soccer club team player players country city year founded stadium home ground based colours colors traditional nickname'
  ).split(' '),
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

/** Prompt content words by first 6 letters; numbers/years stay whole so "2018" never matches "2022". */
function contentWords(text: string): Set<string> {
  return new Set(
    normalizeText(text)
      .split(' ')
      .filter((w) => w.length >= 3 && !FILLER.has(w))
      .map((w) => (/^\d+$/.test(w) ? w : w.slice(0, 6))),
  );
}

/** Extract explicit 4-digit football years (1860-2099), and the short form of a tournament ("Euro 96"). */
function yearsOf(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/\b(18\d\d|19\d\d|20\d\d)\b/g)) out.add(m[1]!);
  for (const m of text.matchAll(/\b(?:euro|italia|usa|france|mexico|espana) ?['’]?(\d\d)\b(?![-/\d])/gi)) out.add(`${Number(m[1]) < 60 ? 20 : 19}${m[1]}`);
  return out;
}

const COUNT_ANSWER =
  /^(?:\d+|none|never|once|twice|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)(?: (?:times?|goals?))?$/;
/** Words with a capital letter that name nobody, and those of the competitions themselves. */
const NOT_A_NAME = new Set(
  (
    'which who whom whose what when where how in on at by of for from with after before as the an and only ' +
    'january february march april may june july august september october november december ' +
    'uefa fifa afc caf conmebol concacaf fa efl european euro euros europa conference cup cups copa coupe coppa pokal dfb world club champions ' +
    'championship championships league leagues premier serie bundesliga liga libertadores sudamericana afcon africa nations asian afro gold ' +
    'super intercontinental ballon or golden boot ball award'
  ).split(' '),
);

/** Who a prompt is about: the words with a capital letter besides the competition, by their first six letters. */
function namesOf(text: string): Set<string> {
  const out = new Set<string>();
  const plain = text.replace(/['’]s\b/g, '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  for (const [name] of plain.matchAll(/\b[A-Z][A-Za-z]+/g)) {
    const w = name.toLowerCase();
    if (!NOT_A_NAME.has(w)) out.add(w.slice(0, 6));
  }
  return out;
}

/** The stages of a competition a prompt names. "Round of 16" and "last 16" are one. */
function stagesOf(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.toLowerCase().matchAll(/\b(quarter|semi)[- ]?finals?\b|\b(third)[- ]place|\b(?:last|round of)[- ](16|32)\b|\b(final)\b/g)) {
    out.add((m[1] ?? m[2] ?? m[3] ?? m[4])!);
  }
  return out;
}

/**
 * True when two alike questions with one answer plainly ask two facts: each names somebody, they have nobody in common
 * ("two" titles of one club, "two" of another), and the answer is a mere number, or they are about two stages. One
 * name in common is enough to leave the pair in: the same fact is often told with one name more.
 */
function asksAnotherFact(a: string, b: string, normAnswer: string): boolean {
  const sa = stagesOf(a), sb = stagesOf(b);
  const otherStage = sa.size > 0 && sb.size > 0 && ![...sa].some((x) => sb.has(x));
  if (!otherStage && !COUNT_ANSWER.test(normAnswer)) return false;
  const na = namesOf(a), nb = namesOf(b);
  return na.size > 0 && nb.size > 0 && ![...na].some((x) => nb.has(x));
}

/** True when both questions name explicit years and share none (e.g. 2018 final vs 2022 final). */
function hasDisjointYears(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (!a.size || !b.size) return false;
  for (const y of a) if (b.has(y)) return false;
  return true;
}

/** True when two normalized answers refer to the same answer (exact match or >=5-char containment). */
function sameAnswer(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  return a.length >= 5 && b.length >= 5 && (a.includes(b) || b.includes(a));
}

/** True when two answers share at least one meaningful >=5-char token (e.g. "duomo" in phrasing variants). */
function sharesAnswerToken(a: string, b: string): boolean {
  if (!a || !b) return false;
  const tokA = a.split(' ').filter((w) => w.length >= 5);
  if (!tokA.length) return false;
  const setB = new Set(b.split(' ').filter((w) => w.length >= 5));
  return tokA.some((w) => setB.has(w));
}

/** Calibrated against the live 15k+ public MCQ bank. */
const SAME_ANSWER_PROMPT_SCORE = 0.45;
const SAME_ANSWER_MIN_WORDS = 2;
const NEAR_VERBATIM_PROMPT_SCORE = 0.85;
const NEAR_VERBATIM_MIN_WORDS = 3;
const TOP_PAIRS = 10;
const CHUNK_SIZE = 400;
const TIME_SLICE_MS = 8;

const nextTick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface IndexState {
  ordered: BankQuestion[];
  wordSets: Array<Set<string>>;
  normAnswers: string[];
  yearSets: Array<Set<string>>;
  docFreq: Map<string, number>;
  norms: number[];
  common: number;
  n: number;
}

function prepareIndex(all: readonly BankQuestion[]): IndexState {
  const ordered = [...all].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  const wordSets = ordered.map((q) => contentWords(q.prompt));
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
  return { ordered, wordSets, normAnswers, yearSets, docFreq, norms, common, n };
}

function stepIndex(
  state: IndexState,
  posting: Map<string, number[]>,
  pairs: RepeatPair[],
  i: number,
  cutoff: number,
  /** Every question it looks like, and not only the one it looks like most. */
  every = false,
): boolean {
  const { ordered, wordSets, normAnswers, yearSets, docFreq, norms, common, n } = state;
  const rare = (w: string) => Math.log((n + 1) / (docFreq.get(w) ?? 1));
  const q = ordered[i]!;
  const set = wordSets[i]!;
  const mine = [...set].filter((w) => (docFreq.get(w) ?? Infinity) <= common);
  let wasChecked = false;

  if (q.createdAt.getTime() >= cutoff) {
    wasChecked = true;
    const sharedWeight = new Map<number, number>();
    const sharedCount = new Map<number, number>();
    for (const w of mine) {
      const list = posting.get(w);
      if (!list) continue;
      const weight = rare(w);
      for (const j of list) {
        sharedWeight.set(j, (sharedWeight.get(j) ?? 0) + weight);
        sharedCount.set(j, (sharedCount.get(j) ?? 0) + 1);
      }
    }

    let found: Array<{ j: number; score: number }> = [];
    const ans = normAnswers[i]!;
    const denomI = norms[i]!;
    const yrsI = yearSets[i]!;
    for (const [j, num] of sharedWeight) {
      const cnt = sharedCount.get(j) ?? 0;
      if (cnt < SAME_ANSWER_MIN_WORDS) continue;
      if (hasDisjointYears(yrsI, yearSets[j]!)) continue;
      const score = num / (denomI * norms[j]!);
      const ansJ = normAnswers[j]!;
      const isMatch =
        (sameAnswer(ans, ansJ) && score >= SAME_ANSWER_PROMPT_SCORE) ||
        (cnt >= NEAR_VERBATIM_MIN_WORDS && score >= NEAR_VERBATIM_PROMPT_SCORE && sharesAnswerToken(ans, ansJ));
      if (isMatch && (every || score > (found[0]?.score ?? 0)) && !asksAnotherFact(q.prompt, ordered[j]!.prompt, ans)) {
        found = every ? [...found, { j, score }] : [{ j, score }];
      }
    }

    for (const { j, score } of found) {
      const twin = ordered[j]!;
      pairs.push({
        questionId: q.id,
        twinId: twin.id,
        prompt: q.prompt.slice(0, 160),
        twinPrompt: twin.prompt.slice(0, 160),
        answer: q.answer.slice(0, 80),
        score: Math.round(score * 100) / 100,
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
  return wasChecked;
}

function finalizeRepeats(pairs: RepeatPair[], checked: number, windowDays: number): RepeatsSummary {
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

/**
 * Pure synchronous repeat counter for tests and small batches.
 * Counts how many questions published in the last `windowDays` repeat an older question in the bank.
 */
export function countRepeats(all: readonly BankQuestion[], now: Date, windowDays = 7): RepeatsSummary {
  if (!all.length) return { windowDays, checked: 0, likelyRepeats: 0, ratePct: 0, topPairs: [] };
  const cutoff = now.getTime() - windowDays * DAY;
  const state = prepareIndex(all);
  const posting = new Map<string, number[]>();
  const pairs: RepeatPair[] = [];
  let checked = 0;
  for (let i = 0; i < state.n; i++) {
    if (stepIndex(state, posting, pairs, i, cutoff)) checked++;
  }
  return finalizeRepeats(pairs, checked, windowDays);
}

/** Pure: every question of the bank, and of the new ones themselves, that one of these new questions looks like. */
export function repeatsOf(fresh: ReadonlyArray<Omit<BankQuestion, 'createdAt'>>, bank: readonly BankQuestion[]): RepeatPair[] {
  const ids = new Set(fresh.map((q) => q.id));
  const old = bank.filter((q) => !ids.has(q.id));
  const after = new Date(old.reduce((last, q) => Math.max(last, q.createdAt.getTime()), 0) + 1);
  const state = prepareIndex([...old, ...fresh.map((q) => ({ ...q, createdAt: after }))]);
  const pairs: RepeatPair[] = [];
  const posting = new Map<string, number[]>();
  for (let i = 0; i < state.n; i++) stepIndex(state, posting, pairs, i, after.getTime(), true);
  return pairs;
}

async function prepareIndexAsync(all: readonly BankQuestion[]): Promise<IndexState> {
  const ordered = [...all].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  const n = ordered.length;
  const wordSets: Array<Set<string>> = new Array(n);
  const normAnswers: string[] = new Array(n);
  const yearSets: Array<Set<string>> = new Array(n);
  const docFreq = new Map<string, number>();

  for (let i = 0; i < n; i++) {
    if (i > 0 && i % (CHUNK_SIZE * 4) === 0) await nextTick();
    const q = ordered[i]!;
    const set = contentWords(q.prompt);
    wordSets[i] = set;
    normAnswers[i] = normalizeText(q.answer);
    yearSets[i] = yearsOf(q.prompt);
    for (const w of set) docFreq.set(w, (docFreq.get(w) ?? 0) + 1);
  }
  const rare = (w: string) => Math.log((n + 1) / (docFreq.get(w) ?? 1));
  const common = Math.max(5, n * 0.1);
  const norms: number[] = new Array(n);
  for (let i = 0; i < n; i++) {
    if (i > 0 && i % (CHUNK_SIZE * 4) === 0) await nextTick();
    norms[i] = Math.sqrt([...wordSets[i]!].reduce((acc, w) => acc + rare(w), 0)) || 1;
  }
  return { ordered, wordSets, normAnswers, yearSets, docFreq, norms, common, n };
}

/**
 * Cooperative async repeat counter for the API server: yields to the event loop in small chunks
 * across both indexing and matching so computing on 15k+ questions never stalls API requests.
 */
export async function countRepeatsAsync(all: readonly BankQuestion[], now: Date, windowDays = 7, /** Which of the new ones are counted. */ counts: (q: BankQuestion) => boolean = () => true): Promise<RepeatsSummary> {
  if (!all.length) return { windowDays, checked: 0, likelyRepeats: 0, ratePct: 0, topPairs: [] };
  const cutoff = now.getTime() - windowDays * DAY;
  await nextTick();
  const state = await prepareIndexAsync(all);
  const posting = new Map<string, number[]>();
  const pairs: RepeatPair[] = [];
  let checked = 0;
  let sliceStart = performance.now();
  for (let i = 0; i < state.n; i++) {
    if (i > 0 && (i % CHUNK_SIZE === 0 || (i % 25 === 0 && performance.now() - sliceStart >= TIME_SLICE_MS))) {
      await nextTick();
      sliceStart = performance.now();
    }
    if (stepIndex(state, posting, pairs, i, counts(state.ordered[i]!) ? cutoff : Infinity)) checked++;
  }
  return finalizeRepeats(pairs, checked, windowDays);
}

/**
 * The games and the quiz pages apart. No game asks a question of the pages, so no player meets one twice there; in the last week of 2026
 * they were a third of the new ones, and two thirds of the repeats had one of them on either side.
 */
export async function countGamesAndPages(bank: readonly BankQuestion[], now: Date): Promise<RepeatsSummary> {
  const games = await countRepeatsAsync(bank.filter((q) => !q.page), now);
  const { checked, likelyRepeats, ratePct } = await countRepeatsAsync(bank, now, games.windowDays, (q) => Boolean(q.page));
  return { ...games, pages: { checked, likelyRepeats, ratePct } };
}

/**
 * Reads published public MCQ questions with strict `jsonb_typeof` guards and zero unsafe casts
 * so a malformed payload row can never throw and take down HQ output alarms. One without an English prompt is left out
 * below and not in the query: with that condition in it the database expects 64 rows instead of 15,000, looks every one up
 * by itself, and took 7.5 seconds instead of 1.5.
 */
export async function readBankQuestions(tx: Db): Promise<BankQuestion[]> {
  const rows = await tx<Array<{ id: string; prompt: string | null; answer: string | null; created_at: Date; page: boolean }>>`
    SELECT q.id::text AS id,
           q.prompt ->> 'en' AS prompt,
           CASE
             WHEN jsonb_typeof(qp.payload -> 'options') = 'array' THEN (
               SELECT opt -> 'text' ->> 'en'
                 FROM jsonb_array_elements(qp.payload -> 'options') opt
                WHERE jsonb_typeof(opt) = 'object'
                  AND (
                    opt -> 'is_correct' = 'true'::jsonb
                    OR opt -> 'isCorrect' = 'true'::jsonb
                    OR lower(coalesce(opt ->> 'is_correct', '')) = 'true'
                    OR lower(coalesce(opt ->> 'isCorrect', '')) = 'true'
                  )
                LIMIT 1
             )
             ELSE NULL
           END AS answer,
           q.created_at,
           q.visibility = 'public' AND NOT q.ranked_eligible AS page
      FROM public.questions q
      JOIN public.question_payloads qp ON qp.question_id = q.id
     WHERE q.status = 'published'
       AND q.visibility IN ('public', 'local')
       AND q.type = 'mcq_single'`;
  return rows
    .filter((r): r is { id: string; prompt: string; answer: string | null; created_at: Date; page: boolean } => typeof r.prompt === 'string' && r.prompt.trim().length > 0)
    .map((r) => ({ id: r.id, prompt: r.prompt, answer: r.answer ?? '', createdAt: new Date(r.created_at), page: r.page }));
}
