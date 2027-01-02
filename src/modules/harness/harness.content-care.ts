import { createHash } from 'node:crypto';
import { z } from 'zod';
import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { gptSample } from './harness.gpt-sample.js';
import { hasShowDrafts } from '../practice-questions/practice-questions.js';
import { CHECKER_FAMILY, isBankCopy, kickOffPoolId, kickOffStatPoolId, contentHash, englishHash, evidenceUrl, heldElsewhere, loadable, modelFamily, type CheckVerdict, ZONE_OFF_PER_DAY, ZONE_PUBLISH_LOCK } from '../room/content-checks.js';
export { modelFamily };
import { ttlCache } from '../hq/hq.cache.js';
import { boundedAll } from '../hq/hq.concurrency.js';
import { rankedBankSql } from '../room/room.repo.js';
import { zoneCategoryCatalog, ZONE_PICKABLE_MIN, ZONE_PICKABLE_STATS_MIN } from '../room/games/zone-match/zone-match.categories.js';
import { zoneMcqPoolItemSchema, zoneStatPoolItemSchema } from '../room/games/zone-match/zone-match.engine.js';
import { languageGaps } from '../room/room.languages.js';
import { ROOM_LOCALES } from '../room/room.types.js';

// The daily check of a game's questions (harness.content_rounds). Kick Off first.
// A few times a day a round of questions goes to two agents of different model
// families. They answer without seeing our answer; this file compares and
// decides, so no agent can switch anything on or off by itself:
//   both agree with us          → confirmed
//   both object (same round)    → switched off
//   one objects                 → stays on, asked again first thing next round (switched off only when both object at once)
//   "could not confirm it"      → never an objection: asked again in its turn (an objection needs evidence too)
//   kept by a person            → left alone while it reads as they kept it
//   a new question, both agree  → added; anything else → never tried again
// Both read every language as well: a translation that asks something else is an objection like any other.
// New questions come first from the writer (harness.content_write_items, what HQ's
// "Write more" asked for), then from the published question bank, the emptiest categories
// first: only those the quality judge called good (content_quality), or that were made
// under the editors' rules (a contract with `bar`), see `letsIn`. Checkers fail too, so a round
// whose answers look like a broken checker changes nothing (see `trouble`), and no day
// switches off more than a few.

type Db = typeof sql;
type Text = Record<string, string>;
const GAME = 'zone_match';
const PER_ROUND = 20;
const NEW_PER_ROUND = 5;
/** Written questions one round asks about at most, unless content_check.zone_match.written_per_round says less: they wait for nothing else. */
const WRITTEN_PER_ROUND = 10;
/** A category with this many questions gets no new ones (the editors, 23 December 2026: a category grows to 300). */
export const ENOUGH = 300;
/** Bank questions a round reads at once and at most to find its new ones. */
const BANK_ROWS_READ = 60;
const BANK_ROWS_MOST = 300;
/** Of one category in one round. */
const NEW_PER_CATEGORY = 2;
/** Places a round keeps for questions loaded switched off, however many new ones the agents wrote. */
const PENDING_KEPT = 2;
export const CHECKERS = [{ slug: 'answer-checker-codex', checker: 'codex' }, { slug: 'answer-checker-claude', checker: 'claude' }] as const;

type Reader = <T extends readonly unknown[]>(strings: TemplateStringsArray, ...values: unknown[]) => Promise<T>;
/**
 * Whether the daily check can run now, and if not why: on production, its switch on, both checker agents active, the
 * agent worker not paused (harness.settings). The daily writer asks for nothing and HQ shows written questions as waiting otherwise.
 */
export async function checkReady(db: Reader = sql as unknown as Reader): Promise<{ ready: boolean; why: string | null }> {
  const [row] = await db<Array<{ on: boolean; active: number; paused: boolean }>>`
    SELECT coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = ${`content_check.${GAME}.on`}), false) AS on,
           (SELECT count(*)::int FROM harness.agents WHERE slug = ANY(${CHECKERS.map((c) => c.slug)}::text[]) AND status = 'active') AS active,
           coalesce((SELECT paused FROM harness.settings LIMIT 1), false) AS paused`;
  // Run by the reports scheduler, which runs on production only (owner); local runs it by hand.
  if (config.NODE_ENV === 'staging') return { ready: false, why: 'the daily check and the writer run on production only' };
  if (!row?.on) return { ready: false, why: 'the daily check is off' };
  if ((row.active ?? 0) < CHECKERS.length) return { ready: false, why: 'a checker agent is not active' };
  if (row.paused) return { ready: false, why: 'the agents are paused' };
  return { ready: true, why: null };
}
const GIVE_UP_HOURS = 24;
/** What was asked is kept this long; what came of it stays in content_checks and content_changes. */
const KEEP_DAYS = 90;
/** More than this share of a round switched off, or objected to by one checker, says the checker is off, not the questions. */
const TOO_MANY = 0.3;
/** With fewer live questions than this a share says nothing. */
export const ENOUGH_TO_JUDGE = 8;
/** Places a round keeps for questions a daily checker objected to, before new ones fill it: they never wait forever. */
const RECHECKS_PER_ROUND = 2;
/** Places for new questions in a round of `size`: enough live ones stay to judge by, and the recheck places are kept. */
const roomForNew = (size: number) => Math.max(0, (size >= ENOUGH_TO_JUDGE * 2 ? size - ENOUGH_TO_JUDGE : Math.floor(size / 2)) - RECHECKS_PER_ROUND);
/** Written questions a day's check budget can take at most, round by round as the daily check deals them. */
export const writtenPerDay = (budget: number, perRound = WRITTEN_PER_ROUND) => {
  const b = Math.max(0, Math.floor(budget));
  return Math.floor(b / PER_ROUND) * Math.min(perRound, roomForNew(PER_ROUND)) + Math.min(perRound, roomForNew(b % PER_ROUND));
};
/** Places for written questions in a round, by the setting. The daily writer counts with the same. */
export const writtenPerRound = async (db: Reader = sql as unknown as Reader): Promise<number> => {
  const [row] = await db<Array<{ value: unknown }>>`SELECT value FROM harness.policies WHERE key = ${`content_check.${GAME}.written_per_round`}`;
  return typeof row?.value === 'number' ? Math.min(WRITTEN_PER_ROUND, Math.max(0, Math.floor(row.value))) : WRITTEN_PER_ROUND;
};
/** The most one day switches off; what is over waits for the next. */
const OFF_PER_DAY = ZONE_OFF_PER_DAY;
const VERDICTS = new Set(['ok', 'wrong', 'ambiguous', 'stale', 'off_category', 'weak']);
const LETTERS = 'ABCD';

/** `value`: our number, for a number question; the checkers are not shown it and work out their own. */
export interface Asked { id: string; hash: string; doubted?: boolean; /** Read by a second Claude last time, asked again because GPT has room. */ again?: boolean; /** Asked before others because it reads differently from its question in the bank (harness.kick-off-copies.ts). */ listed?: boolean; order: number[] | null; correctIndex: number | null; value?: number | null; precision?: number | null; candidate?: { difficulty: string; fingerprint: string; payload: Record<string, unknown>; tag?: 'mcq' | 'stat'; written?: boolean; bankId?: string; pooled?: boolean } }
export interface Answer { id: string; answer: string | null; value?: number | null; verdict: string; how: string; note: string | null; url: string | null; translations?: Array<{ lang: string; problem: string }> | null }
export interface Judged { verdict: CheckVerdict; how: 'known' | 'web' | 'unsure'; note: string | null; url: string | null }

const hex = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);
/** The pool id of a bank question, as kickOffPoolId in content-checks makes it in SQL. */
export const poolIdOf = (bankId: string) => `zq-${hex(bankId)}`;

/** Pure: the order the options are shown in, its own for every question and round, so an agent learns nothing from a position. */
export function optionOrder(id: string, salt: string): number[] {
  return [0, 1, 2, 3].sort((a, b) => (hex(`${salt}${id}${a}`) < hex(`${salt}${id}${b}`) ? -1 : 1));
}

/** Pure: whether a checker's number is ours, to the decimals the game scores (its precision): never "close enough". */
export const sameNumber = (ours: number, theirs: number, precision = 0) => {
  // The game's own scoring units (engine/numericDuel.ts): equal there means the same answer.
  const scale = 10 ** Math.max(0, Math.min(3, Math.floor(precision)));
  return Math.round(ours * scale) === Math.round(theirs * scale);
};

/** Pure: what one checker's answer means next to ours. A missing or unreadable answer is "unsure", never "ok". */
export function judge(asked: Asked, a: Answer | undefined): Judged {
  const url = evidenceUrl(a?.url);
  // "Looked it up" without the page is not evidence.
  const how = a?.how === 'known' || (a?.how === 'web' && url) ? a.how : 'unsure';
  const rest = { how, note: a?.note?.trim().slice(0, 600) || null, url } as const;
  if (!a) return { verdict: 'unsure', ...rest };
  // No list at all is no report on the other languages, and a list (or an entry) that cannot be read is no report
  // either: neither lets the answer approve. The answer is still compared, so a different answer stays an objection.
  const list: unknown[] = Array.isArray(a.translations) ? a.translations : [];
  const noReport = a.translations == null || !Array.isArray(a.translations);
  // Each fault names one of our languages (tr-TR is tr) and what is wrong; one that does not cannot be read.
  const read = list.map((x) => {
    const t = x as { lang?: unknown; problem?: unknown } | null;
    const lang = typeof t?.lang === 'string' ? t.lang.trim().toLowerCase().split(/[-_]/)[0]! : '';
    return (ROOM_LOCALES as readonly string[]).includes(lang) && typeof t?.problem === 'string' && t.problem.trim() ? { lang, problem: t.problem.trim() } : null;
  });
  const faults = read.filter((t): t is { lang: string; problem: string } => t !== null);
  const unreadable = noReport || read.length > faults.length;
  // A wrong translation is a fault whatever the checker made of the answer.
  const translation = faults.length > 0 ? { verdict: 'translation' as const, ...rest, note: faults.map((t) => `${t.lang}: ${t.problem}`).join(' · ').slice(0, 600) } : null;
  // Whatever else is missing or unreadable in the answer, a translation fault it names stands on its own.
  if (!(VERDICTS.has(a.verdict) || a.verdict === 'unsure') || a.verdict === 'unsure') return translation ?? { verdict: 'unsure', ...rest };
  if (asked.order) {
    const at = LETTERS.indexOf((a.answer ?? '').trim().toUpperCase().slice(0, 1) || '-');
    if (at >= 0 && asked.order[at] !== asked.correctIndex) return { verdict: 'other_answer', ...rest };
    if (at < 0 && a.verdict === 'ok') return translation ?? { verdict: 'unsure', ...rest };
  } else if (typeof asked.value === 'number') {
    // A number question is answered blind: the checker's own number has to be ours.
    const theirs = typeof a.value === 'number' && Number.isFinite(a.value) ? a.value : null;
    if (theirs !== null && !sameNumber(asked.value, theirs, asked.precision ?? 0)) return { verdict: 'other_answer', ...rest, note: `Their number: ${theirs}${rest.note ? `. ${rest.note}` : ''}`.slice(0, 600) };
    if (theirs === null && a.verdict === 'ok') return translation ?? { verdict: 'unsure', ...rest };
  }
  if (a.verdict === 'ok' && translation) return translation;
  if (a.verdict === 'ok' && unreadable) return { verdict: 'unsure', ...rest };
  if (a.verdict === 'ok' && how === 'unsure') return { verdict: 'unsure', ...rest };
  return { verdict: a.verdict as CheckVerdict, ...rest };
}

/** Pure: an approval or objection counts only with evidence (known, or a page); a translation fault needs none. */
export function judgeWithEvidence(asked: Asked, a: Answer | undefined): Judged {
  const j = judge(asked, a);
  if (j.verdict === 'translation' || j.verdict === 'unsure' || j.how !== 'unsure') return j;
  // The answer part lacks evidence; a translation fault it named still stands on its own.
  return a ? judge(asked, { ...a, verdict: 'unsure' }) : { ...j, verdict: 'unsure' };
}


/** An objection names a fault. "unsure" does not: an agent without its web search says it about everything. */
const objects = (v: CheckVerdict) => v !== 'ok' && v !== 'unsure';

export type Outcome = 'confirmed' | 'secondLook' | 'switchedOff' | 'added' | 'turnedDown';
/**
 * Pure: what happens to a question. Switched off only when both checkers object in the same round: one objecting while
 * the other agrees (this time or in turns) leaves it on, for a person to look at.
 */
export function decide(judged: ReadonlyArray<{ checker: string; verdict: CheckVerdict }>, { candidate }: { candidate: boolean }): Outcome {
  if (judged.length >= 2 && judged.every((j) => j.verdict === 'ok')) return candidate ? 'added' : 'confirmed';
  if (candidate) return 'turnedDown';
  const now = judged.filter((j) => objects(j.verdict)).map((j) => j.checker);
  return new Set(now).size >= 2 ? 'switchedOff' : 'secondLook';
}

/** Pure: drawn as they come, so the answers to it say something about the checkers. */
const drawn = (a: Asked): boolean => !a.candidate && !a.doubted && !a.listed;
/** `hold`: the check switches itself off until a person has looked. `careful`: the round counts, but nothing goes off in it. Neither: the round does not count. */
export interface Trouble { hold: boolean; careful?: boolean; why: string }
type Settled = ReadonlyArray<{ outcome: Outcome; judged: ReadonlyArray<{ checker: string } & Judged> }>;
/** What a round's ordinary questions said about its checkers, kept with the round. */
export interface Score { of: number; off: number; against: Record<string, number> }
export const scoreOf = (live: Settled): Score => ({
  of: live.length, off: live.filter((r) => r.outcome === 'switchedOff').length,
  against: Object.fromEntries((live[0]?.judged ?? []).map(({ checker }) => [checker, live.filter((r) => r.judged.some((j) => j.checker === checker && objects(j.verdict))).length])),
});
/** This share of one round is a broken checker without looking at others. */
const PLAINLY_BROKEN = 0.6;
/** From so many questions on a share above TOO_MANY is the checker, not a few bad questions that came together (questions of one batch share their faults). */
const ENOUGH_TO_HOLD = 16;
/** So many earlier rounds are counted with this one. */
export const ROUNDS_BEFORE = 2;
/**
 * Pure: whether a round's answers look like a broken checker rather than bad questions. `before`: the scores of the last
 * rounds, since the check was switched on; they only weigh in when this round is over TOO_MANY itself (a good round ends it).
 */
export function trouble(live: Settled, skipped: number, before: readonly Score[] = []): Trouble | null {
  const size = live.length + skipped;
  if (skipped > 0 && skipped / size > TOO_MANY) return { hold: false, why: `${skipped} of ${size} questions were left unanswered by a checker` };
  const now = scoreOf(live);
  if (live.length < ENOUGH_TO_JUDGE) {
    // Too few to call anybody broken, but a checker that objects to most of them does not decide about new questions either.
    const [checker, n] = Object.entries(now.against).sort((a, b) => b[1] - a[1])[0] ?? ['', 0];
    if (n < 2 || n / now.of <= TOO_MANY) return null;
    const all = [now, ...before]; const of = all.reduce((m, s) => m + s.of, 0); const sum = all.reduce((m, s) => m + (s.against[checker] ?? 0), 0);
    return of >= ENOUGH_TO_HOLD && sum / of > TOO_MANY ? { hold: true, why: `one checker (${checker}) objected to ${sum} of ${of} live questions` }
      : { hold: false, careful: true, why: `one checker (${checker}) objected to ${n} of only ${now.of} live questions` };
  }
  const all = [now, ...before];
  const of = all.reduce((n, s) => n + s.of, 0);
  const found: Trouble[] = [];
  const weigh = (count: (s: Score) => number, say: (n: number, of: number) => string) => {
    const here = count(now); const sum = all.reduce((n, s) => n + count(s), 0);
    if (here / now.of <= TOO_MANY) return;
    if (here / now.of >= PLAINLY_BROKEN) found.push({ hold: true, why: say(here, now.of) });
    else if (of >= ENOUGH_TO_HOLD && sum / of > TOO_MANY) found.push({ hold: true, why: say(sum, of) });
    else found.push({ hold: false, careful: true, why: say(here, now.of) });
  };
  weigh((s) => s.off, (n, m) => `${n} of ${m} live questions would have been switched off`);
  for (const { checker } of live[0]!.judged) {
    weigh((s) => s.against[checker] ?? 0, (n, m) => `one checker (${checker}) objected to ${n} of ${m} live questions`);
    const unsure = live.filter((r) => r.judged.find((j) => j.checker === checker)!.verdict === 'unsure').length;
    if (unsure / live.length > 0.5) found.push({ hold: false, why: `one checker (${checker}) could not confirm ${unsure} of ${live.length} questions` });
  }
  return found.find((t) => t.hold) ?? found.find((t) => !t.careful) ?? found[0] ?? null;
}
/** The scores of the last rounds that counted, since the check was last switched on. */
export async function scoresBefore(tx: Db, game: string): Promise<Score[]> {
  const rows = await tx<Array<{ score: Score }>>`
    SELECT result->'score' AS score FROM harness.content_rounds WHERE game = ${game} AND status = 'done' AND result ? 'score'
       AND created_at >= (SELECT updated_at FROM harness.policies WHERE key = ${`content_check.${game}.on`}) ORDER BY number DESC LIMIT ${ROUNDS_BEFORE}`;
  return rows.map((r) => r.score);
}

/**
 * Pure: why these answers are not two opinions, or null. Two different model families, as they actually ran (two answers
 * of one family are one opinion), each also of the family its name stands for: the seed and HQ judge stored checks by that
 * name. One exception (`standsIn`): while Codex cannot answer, another Claude model may take its place.
 */
export function pairTrouble(answers: ReadonlyArray<{ checker: string; model: string | null }>): string | null {
  if (standsIn(answers)) return null;
  const families = answers.map((a) => modelFamily(a.model));
  return families.some((f) => f === null) || new Set(families).size < CHECKERS.length || answers.some((a, i) => CHECKER_FAMILY[a.checker] !== families[i])
    ? `the checkers must be two different model families, or two different Claude models while Codex is away (they ran on ${answers.map((a) => a.model ?? 'an unknown model').join(' and ')})` : null;
}
/**
 * Pure: whether a second Claude model answered in Codex's place (owner, 25 December 2026: new questions do not wait days
 * for one maker's limit). Such a pair lets a question in or confirms it, but never switches a live one off: two models
 * of one maker can share a mistake, and what is live was agreed by two makers.
 */
export function standsIn(answers: ReadonlyArray<{ checker: string; model: string | null }>): boolean {
  const [codex, claude] = ['codex', 'claude'].map((checker) => answers.find((a) => a.checker === checker)?.model ?? null);
  return answers.length === CHECKERS.length && modelFamily(codex) === 'claude' && modelFamily(claude) === 'claude' && codex !== claude;
}

const SAY: Record<CheckVerdict, string> = {
  ok: 'fine', wrong: 'the question or our answer is wrong', other_answer: 'gave another answer', ambiguous: 'more than one answer is right', stale: 'no longer true, or will not stay true',
  off_category: 'not about its category', weak: 'gives itself away or makes little sense', translation: 'a translation is wrong', unsure: 'could not confirm it',
};
/** The model that really answered: an agent can be set to another one in HQ. */
const nameOf = (j: { checker: string; model?: string | null }) => (/^gemini/.test(j.model ?? '') ? 'Gemini' : /^(gpt|codex)/.test(j.model ?? '') || (!j.model && j.checker === 'codex') ? 'Codex' : /^claude/.test(j.model ?? '') || !j.model ? 'Claude' : j.model);
/** Pure: why, in a person's words. */
export const reasonOf = (judged: ReadonlyArray<{ checker: string; model?: string | null } & Judged>) =>
  judged.filter((j) => j.verdict !== 'ok').map((j) => `${nameOf(j)}: ${SAY[j.verdict]}${j.note ? ` (${j.note})` : ''}`).join(' · ').slice(0, 500);

// ── new questions from the bank ────────────────────────────────────────────

const PICTURE = /\b(pictured?|image|photo(graph)?|(?<!\bcards? (?:(?:was|were|are|is|been|being) )?)shown(?! (a|an|the|his|her|their|two|three|only|no|just|any|more|straight)\b)|look at|logo above|seen here)\b/i;
/** Pure: whether a question only makes sense with a picture. */
export const needsPicture = (prompt: string) => PICTURE.test(prompt);
/** Wording that stops being true by itself. */
const LIVE = /\b(current|currently|still|to date|so far|as of|holds the record|all-time|most successful|youngest ever|oldest ever|the only(?! goal\b(?!.*\b(history|ever|career)\b))|is the (youngest|oldest|most|fastest|last)|has (won|scored|played|made) the most)\b/i;
const STOP = new Set('the a an of in at to was were is are did do how many which who what for by with and on his their that has have had fifa uefa'.split(' '));
const words = (s: string) => new Set(s.toLowerCase().normalize('NFD').replace(/[^a-z0-9 ]/g, '').split(/\s+/).filter((w) => w && !STOP.has(w)));
const sameWords = (x: ReadonlySet<string>, y: ReadonlySet<string>): boolean => {
  let both = 0;
  for (const w of x) if (y.has(w)) both += 1;
  return both / Math.max(1, x.size + y.size - both) >= 0.6;
};
interface Wording { en: string; value?: unknown }
interface AskedList { has(q: Wording): boolean; add(q: Wording): void }
const YEARS = /\b(?:18|19|20)\d\d\b/g;
/** The same question in other words: many asked before, each split into words once. Two that name different years are not the same. */
export function askedBefore(questions: readonly Wording[]): AskedList {
  const read = ({ en }: Wording) => ({ words: words(en), years: [...(en.match(YEARS) ?? [])] as string[] });
  const asked = questions.map(read);
  return {
    has: (q) => { const its = read(q); return asked.some((a) => (!a.years.length || !its.years.length || a.years.some((y) => its.years.includes(y))) && sameWords(a.words, its.words)); },
    add: (q) => void asked.push(read(q)),
  };
}
const NAMES = /\p{Lu}[\p{L}\p{M}'’.-]*|\d+(?:[/–-]\d+)?/gu;
interface ReadNumber { words: Set<string>; names: Set<string>; value: unknown }
const readNumber = ({ en, value }: Wording): ReadNumber =>
  // (The first word has a capital because it is first.)
  ({ words: words(en), names: new Set(en.replace(/^\P{L}*\p{L}+/u, '').normalize('NFC').match(NAMES) ?? []), value });
/**
 * Pure: the same number question. Those of one kind share most of their words ("How many times did … play for …?"), so
 * it is the same only when the number is too, or when no name and no year tells them apart.
 */
const sameFigure = (a: ReadNumber, b: ReadNumber): boolean => sameWords(a.words, b.words) &&
  ((a.value !== undefined && a.value !== null && Number(a.value) === Number(b.value)) || (a.names.size === b.names.size && [...a.names].every((n) => b.names.has(n))));
export function numbersBefore(questions: readonly Wording[]): AskedList {
  const asked = questions.map(readNumber);
  return { has: (q) => { const its = readNumber(q); return asked.some((a) => sameFigure(a, its)); }, add: (q) => void asked.push(readNumber(q)) };
}

export interface BankRow { id: string; category_id: string; difficulty: string; prompt: Text; payload: { options?: Array<{ text?: Text; is_correct?: boolean }>; image?: unknown }; checked?: string[] }
/** Pure: a bank question as Kick Off stores it, or null when it cannot be one. */
const BANK_TEXT = z.record(z.string(), z.string().nullable().optional());
const BANK_SHAPE = z.object({
  prompt: BANK_TEXT,
  payload: z.object({ options: z.array(z.object({ text: BANK_TEXT, is_correct: z.boolean().optional() }).passthrough()) }).passthrough(),
});
export function fromBank(row: BankRow, category: Record<string, unknown>): NonNullable<Asked['candidate']> | null {
  // The bank's rows are read as they are: anything not shaped like a four-option question is passed over, never a
  // reason to lose the round.
  if (!BANK_SHAPE.safeParse({ prompt: row.prompt, payload: row.payload }).success) return null;
  const options = row.payload.options ?? [];
  const texts = options.map((o) => o.text ?? {});
  const right = options.flatMap((o, i) => (o.is_correct ? [i] : []));
  if (options.length !== 4 || right.length !== 1 || row.payload.image != null) return null;
  if (new Set(texts.map((t) => (t.en ?? '').trim().toLowerCase())).size < 4) return null;
  if (PICTURE.test(row.prompt.en ?? '') || LIVE.test(row.prompt.en ?? '')) return null;
  if (languageGaps({ sentences: [row.prompt], options: texts }).length > 0) return null;
  const id = poolIdOf(row.id);
  const payload = { id, category, prompt: row.prompt, options: texts, correctIndex: right[0] };
  return zoneMcqPoolItemSchema.safeParse(payload).success ? { difficulty: row.difficulty, fingerprint: hex(`mcq:${row.id}`), payload, bankId: row.id } : null;
}

/** Pure: why a written question cannot be asked as it is, or null when it can. */
export function writtenFault(tag: 'mcq' | 'stat', payload: Record<string, unknown>): string | null {
  const prompt = (payload.prompt ?? {}) as Text;
  if (tag === 'mcq') {
    if (!zoneMcqPoolItemSchema.safeParse(payload).success) return 'Not a valid four-option question';
    if (new Set((payload.options as Text[]).map((o) => (o.en ?? '').trim().toLowerCase())).size < 4) return 'Two options read the same';
    if (PICTURE.test(prompt.en ?? '')) return 'Needs a picture';
    if (LIVE.test(prompt.en ?? '')) return 'Its answer can change';
    const gaps = languageGaps({ sentences: [prompt], options: payload.options as Text[] });
    return gaps.length ? gaps.join('. ') : null;
  }
  if (!zoneStatPoolItemSchema.safeParse(payload).success) return 'Not a valid number question';
  if (PICTURE.test(prompt.en ?? '')) return 'Needs a picture';
  // "As of 2026" says when it was true, so it stays true.
  if (LIVE.test((prompt.en ?? '').replace(/\bas of (the end of )?(19|20)\d\d\b/gi, ''))) return 'Its answer can change';
  const gaps = languageGaps({ sentences: [prompt], options: [], optional: [(payload.unit ?? {}) as Text] });
  return gaps.length ? gaps.join('. ') : null;
}

interface Quality { text_hash: string; verdict: string }
/**
 * Pure: whether a bank question may be asked, `now` being the englishHash of what it says now. The quality judge's word on
 * this very wording decides; without one, only a question made under the editors' rules that still reads as it was made.
 */
export const letsIn = (now: string, judged: Quality | undefined, made: readonly string[]): boolean =>
  (judged?.text_hash === now ? judged.verdict === 'good' : made.includes(now));

export const judgements = async (db: Db, itemIds: readonly string[]): Promise<Map<string, Quality>> => new Map((itemIds.length ? await db<Array<Quality & { item_id: string }>>`
  SELECT item_id, text_hash, verdict FROM content_quality WHERE game = ${GAME} AND item_id = ANY(${itemIds as string[]}::text[])` : []).map((r) => [r.item_id, r]));

/** The wordings of these bank questions as they were made under a contract with the editors' rules (`bar`). */
async function madeByTheRules(db: Db, bankIds: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!bankIds.length) return out;
  const rows = await db<Array<{ id: string; prompt: Text | null; options: Array<{ text?: Text; is_correct?: boolean }> | null }>>`
    SELECT i.question_id::text AS id, i.payload->'prompt' AS prompt, i.payload->'options' AS options FROM harness.items i
      JOIN harness.contracts k ON k.mode = i.mode AND k.version = i.contract_version AND k.body @> '{"bar": 1}'::jsonb
     WHERE i.stage = 'live' AND i.question_id = ANY(${bankIds as string[]}::uuid[])`;
  for (const r of rows) {
    if (!Array.isArray(r.options)) continue;
    const wording = englishHash({ prompt: r.prompt, options: r.options.map((o) => o?.text), correctIndex: r.options.findIndex((o) => o?.is_correct) });
    out.set(r.id, [...(out.get(r.id) ?? []), wording]);
  }
  return out;
}

interface WrittenRow { item_id: string; tag: 'mcq' | 'stat'; difficulty: string; fingerprint: string; payload: Record<string, unknown> }
/** What the writer handed in, oldest first. One that cannot be asked is turned down here with the reason. */
async function writtenQuestions(db: Db, wanted: number): Promise<Asked[]> {
  if (wanted <= 0) return [];
  // One whose request was closed (failed, cancelled) is not asked any more.
  await db`UPDATE harness.content_write_items w SET status = 'turned_down', note = 'Its request was closed', decided_at = now()
    FROM harness.content_write_requests r WHERE r.id = w.request_id AND w.game = ${GAME} AND w.status = 'waiting' AND r.status <> 'checking'`;
  const rows = await db<WrittenRow[]>`
    SELECT w.item_id, w.tag, w.difficulty, w.fingerprint, w.payload FROM harness.content_write_items w
      JOIN harness.content_write_requests r ON r.id = w.request_id AND r.status = 'checking'
     WHERE w.game = ${GAME} AND w.status = 'waiting' ORDER BY w.created_at, w.item_id LIMIT ${wanted * 2} FOR UPDATE OF w SKIP LOCKED`;
  const out: Asked[] = [];
  for (const row of rows) {
    const fault = writtenFault(row.tag, row.payload);
    if (fault) {
      await db`UPDATE harness.content_write_items SET status = 'turned_down', note = ${fault}, decided_at = now() WHERE game = ${GAME} AND item_id = ${row.item_id}`;
      continue;
    }
    if (out.length >= wanted) continue;
    out.push({
      id: row.item_id, hash: contentHash(row.payload), order: null, correctIndex: row.tag === 'mcq' ? Number(row.payload.correctIndex) : null,
      value: row.tag === 'stat' ? Number(row.payload.value) : null,
      precision: row.tag === 'stat' ? Number(row.payload.precision ?? 0) : null,
      candidate: { difficulty: row.difficulty, fingerprint: row.fingerprint, payload: row.payload, tag: row.tag, written: true },
    });
  }
  if (out.length) await db`UPDATE harness.content_write_items SET status = 'asked' WHERE game = ${GAME} AND item_id = ANY(${out.map((a) => a.id)}::text[])`;
  await settleRequests(db);
  return out;
}

/**
 * Pool questions loaded switched off only because nobody had agreed with them as they read now (content_pending,
 * written by the pool load): asked like new ones, switched on when both checkers agree. One changed since is dropped.
 */
async function pendingQuestions(db: Db, wanted: number): Promise<Asked[]> {
  if (wanted <= 0) return [];
  const rows = await db<Array<{ item_id: string; content_hash: string; difficulty: string; fingerprint: string; payload: Record<string, unknown>; tags: string[] }>>`
    WITH tried AS (
      SELECT a->>'id' AS id, max(r.created_at) AS at FROM harness.content_rounds r, jsonb_array_elements(r.asked) AS a
       WHERE r.game = ${GAME} AND r.created_at > now() - interval '90 days' GROUP BY 1)
    SELECT w.item_id, w.content_hash, p.difficulty, p.fingerprint, p.payload, p.tags FROM content_pending w
      JOIN room_pool p ON p.game = w.game AND p.item_id = w.item_id AND NOT p.enabled
      LEFT JOIN tried t ON t.id = w.item_id
     -- Taking turns: never asked first, then the one asked longest ago (a checker that skips some cannot keep them in front).
     WHERE w.game = ${GAME} ORDER BY t.at NULLS FIRST, w.since, w.item_id LIMIT ${wanted * 2}`;
  const judged = await judgements(db, rows.map((r) => r.item_id));
  const out: Asked[] = [];
  for (const row of rows) {
    // Changed since it was put on the list, or judged not good enough as it reads now: off the list, until a pool load
    // puts it on again.
    const j = judged.get(row.item_id);
    if (contentHash(row.payload) !== row.content_hash || (j && j.verdict !== 'good' && j.text_hash === englishHash(row.payload))) {
      await db`DELETE FROM content_pending WHERE game = ${GAME} AND item_id = ${row.item_id}`;
      continue;
    }
    if (out.length >= wanted) break;
    const stat = row.tags.includes('stat');
    out.push({
      id: row.item_id, hash: row.content_hash, order: null, correctIndex: stat ? null : Number(row.payload.correctIndex),
      value: stat ? Number(row.payload.value) : null, precision: stat ? Number(row.payload.precision ?? 0) : null,
      candidate: { difficulty: row.difficulty, fingerprint: row.fingerprint, payload: row.payload, tag: stat ? 'stat' : 'mcq', pooled: true },
    });
  }
  return out;
}

/** A request whose questions are all decided is done; how many passed is counted from its questions. */
async function settleRequests(db: Db): Promise<void> {
  if (!(await db<Array<{ ok: boolean }>>`SELECT to_regclass('harness.content_write_items') IS NOT NULL AS ok`)[0]?.ok) return;
  await db`
    UPDATE harness.content_write_requests r SET
           passed = c.added, updated_at = now(),
           status = CASE WHEN c.open = 0 THEN 'done' ELSE r.status END,
           finished_at = CASE WHEN c.open = 0 THEN now() ELSE r.finished_at END,
           note = CASE WHEN c.open = 0 THEN c.added || ' of ' || c.total || ' passed both checkers' ELSE r.note END
      FROM (SELECT request_id, count(*) FILTER (WHERE status = 'added')::int AS added, count(*) FILTER (WHERE status IN ('waiting', 'asked'))::int AS open, count(*)::int AS total
              FROM harness.content_write_items WHERE game = ${GAME} GROUP BY request_id) c
     WHERE r.id = c.request_id AND r.status = 'checking'`;
  // A request closed meanwhile (failed or cancelled) keeps its status and why; a question of it that went live after
  // all still counts as passed.
  await db`
    UPDATE harness.content_write_requests r SET passed = c.added, updated_at = now()
      FROM (SELECT request_id, count(*) FILTER (WHERE status = 'added')::int AS added FROM harness.content_write_items WHERE game = ${GAME} GROUP BY request_id) c
     WHERE r.id = c.request_id AND r.status IN ('failed', 'cancelled') AND r.passed <> c.added`;
}

export type KickOffWhy = 'waits' | 'held' | 'off' | 'practice' | 'shape' | 'said-no' | 'not-good' | 'not-judged' | 'no-category' | 'full';
/** Pure: why a ready question of the bank is not in Kick Off, by the rules newQuestions follows. */
export function kickOffWhy(q: { bankId: string; open: boolean; pooled: boolean; /** Loaded switched off, only until two checkers agree with it. */ pending?: boolean; asked: boolean; judged: string | undefined; made: boolean; inCategory: number }): KickOffWhy {
  if (q.pooled) return q.pending ? 'waits' : 'off';
  if (/^[0-3]/.test(createHash('md5').update(q.bankId).digest('hex'))) return 'practice';
  if (!q.open) return 'shape';
  if (q.asked) return 'said-no';
  if (q.judged !== undefined ? q.judged !== 'good' : !q.made) return q.judged === undefined ? 'not-judged' : 'not-good';
  if (q.inCategory === 0) return 'no-category';
  return q.inCategory >= ENOUGH ? 'full' : 'waits';
}
const inCategories = ttlCache<string, Map<string, { n: number; category: Record<string, unknown> }>>(600_000);
/** The same for many at once; those Kick Off asks now are left out. Only HQ's list reads it. */
export async function whyNotInKickOff(bankIds: readonly string[]): Promise<Map<string, KickOffWhy>> {
  if (!bankIds.length) return new Map();
  const db = sql as unknown as Db;
  const poolIds = bankIds.map(poolIdOf);
  const [rows, pool, pending, asked, judged, made, categories] = await boundedAll([
    () => db<Array<BankRow & { open: boolean }>>`
      SELECT q.id::text AS id, q.category_id::text AS category_id, q.difficulty, q.prompt, qp.payload, (${rankedBankSql(false, true).open}) IS TRUE AS open
        FROM questions q JOIN question_payloads qp ON qp.question_id = q.id WHERE q.id = ANY(${bankIds as string[]}::uuid[])`,
    () => db<Array<{ item_id: string; enabled: boolean }>>`SELECT item_id, enabled FROM room_pool WHERE game = ${GAME} AND item_id = ANY(${poolIds}::text[])`,
    () => db<Array<{ item_id: string }>>`SELECT item_id FROM content_pending WHERE game = ${GAME} AND item_id = ANY(${poolIds}::text[])`,
    () => db<Array<{ item_id: string; content_hash: string }>>`SELECT DISTINCT item_id, content_hash FROM content_checks WHERE game = ${GAME} AND item_id = ANY(${poolIds}::text[]) AND (checker = ANY(${DAILY}::text[]) OR verdict NOT IN ('ok', 'unsure'))`,
    () => judgements(db, poolIds),
    () => madeByTheRules(db, bankIds),
    () => inCategories.get('all', async () => new Map((await db<Array<{ id: string; n: number; category: Record<string, unknown> }>>`
      SELECT payload->'category'->>'id' AS id, count(*)::int AS n, (array_agg(payload->'category'))[1] AS category FROM room_pool WHERE game = ${GAME} AND enabled AND tags @> ARRAY['mcq']::text[] GROUP BY 1`).map((r) => [r.id, r]))),
  ], 2);
  const state = new Map(pool.map((p) => [p.item_id, p.enabled]));
  const soon = new Set(pending.map((p) => p.item_id));
  // A no counts for the wording it was said to: an editor may have put it right since.
  const said = new Set(asked.map((a) => `${a.item_id}:${a.content_hash}`));
  const out = new Map(rows.filter((r) => state.get(poolIdOf(r.id)) !== true).map((r): [string, KickOffWhy] => {
    const [id, its] = [poolIdOf(r.id), categories.get(r.category_id)];
    const payload = fromBank(r, its?.category ?? { id: r.category_id })?.payload;
    const now = payload && englishHash(payload);
    const verdict = judged.get(id);
    return [r.id, kickOffWhy({
      bankId: r.id, open: r.open && Boolean(payload ?? !its), pooled: state.has(id), pending: soon.has(id), asked: Boolean(payload) && said.has(`${id}:${contentHash(payload!)}`),
      judged: !now || verdict?.text_hash === now ? verdict?.verdict : undefined, made: now ? (made.get(r.id) ?? []).includes(now) : made.has(r.id), inCategory: its?.n ?? 0,
    })];
  }));
  // What a show or the league holds is slow to read, so only for those nothing else keeps out.
  const waits = [...out].flatMap(([id, why]) => (why === 'waits' && !soon.has(poolIdOf(id)) ? [id] : []));
  if (waits.length) {
    const bank = rankedBankSql(await hasShowDrafts(), true);
    const free = new Set((await db<Array<{ id: string }>>`
      WITH ${bank.held}
      SELECT q.id::text AS id FROM questions q JOIN question_payloads qp ON qp.question_id = q.id WHERE q.id = ANY(${waits}::uuid[]) AND ${bank.allowed}`).map((r) => r.id));
    for (const id of waits) if (!free.has(id)) out.set(id, 'held');
  }
  return out;
}

/**
 * New questions for a round, `wanted` in all: those the agents made for Kick Off first, then at most NEW_PER_ROUND the
 * bank had before.
 */
async function newQuestions(db: Db, wanted: number, alsoAsked: readonly string[] = []): Promise<{ made: Asked[]; bank: Asked[] }> {
  if (wanted <= 0) return { made: [], bank: [] };
  // The emptiest categories first, the rest by chance, so they grow side by side.
  const thin = await db<Array<{ id: string; category: Record<string, unknown>; prompts: string[] }>>`
    SELECT payload->'category'->>'id' AS id, (array_agg(payload->'category'))[1] AS category, array_agg(payload->'prompt'->>'en') AS prompts
      FROM room_pool WHERE game = ${GAME} AND enabled AND tags @> ARRAY['mcq']::text[] AND payload->'category'->>'id' ~ '^[0-9a-f-]{36}$'
       -- None for a topic of one country that was stopped.
       AND payload->'category'->>'id' NOT IN (SELECT category_id::text FROM harness.local_topics WHERE state IN ('stopped', 'short'))
     GROUP BY 1 HAVING count(*) < ${ENOUGH} ORDER BY count(*) < ${ZONE_PICKABLE_MIN + 10} DESC, random()`;
  // One being prepared (classic.kick_off.next) opens here once it has a name in every language and a picture. A draft
  // offers it from ZONE_PICKABLE_MIN questions and ZONE_PICKABLE_STATS_MIN number questions on.
  thin.unshift(...await db<typeof thin>`
    SELECT c.id::text AS id, jsonb_build_object('id', c.id, 'name', c.name, 'imageUrl', c.image_url, 'icon', c.icon) AS category, '{}'::text[] AS prompts
      FROM categories c JOIN harness.policies p ON p.key = 'classic.kick_off.next' AND jsonb_typeof(p.value) = 'array' AND p.value ? c.slug
     WHERE c.image_url IS NOT NULL AND c.name ?& ${[...ROOM_LOCALES]}::text[]
       AND NOT EXISTS (SELECT 1 FROM room_pool r WHERE r.game = ${GAME} AND r.enabled AND r.tags @> ARRAY['mcq']::text[] AND r.payload->'category'->>'id' = c.id::text)`);
  // Which of their bank questions may be asked at all, told by ids alone.
  const ids = await db<Array<{ id: string; category_id: string }>>`
    SELECT id::text AS id, category_id::text AS category_id FROM questions
     WHERE category_id = ANY(${thin.map((c) => c.id)}::uuid[]) AND type = 'mcq_single' AND status = 'published' ORDER BY random()`;
  const judged = await judgements(db, ids.map((q) => poolIdOf(q.id)));
  const made = await madeByTheRules(db, ids.map((q) => q.id));
  const hopeful = ids.filter((q) => judged.get(poolIdOf(q.id))?.verdict === 'good' || made.has(q.id));
  const pooled = new Set((await db<Array<{ item_id: string }>>`
    SELECT item_id FROM room_pool WHERE game = ${GAME} AND item_id = ANY(${hopeful.map((q) => poolIdOf(q.id))}::text[])`).map((r) => r.item_id));
  const checked = new Map<string, Set<string>>();
  for (const k of await db<Array<{ item_id: string; content_hash: string }>>`
    SELECT item_id, content_hash FROM content_checks WHERE game = ${GAME} AND item_id = ANY(${hopeful.map((q) => poolIdOf(q.id))}::text[])
       -- Asked here before, or turned down by anybody. An approval from outside that let nothing in is no reason to skip it.
       AND (checker = ANY(${DAILY}::text[]) OR verdict NOT IN ('ok', 'unsure'))`) {
    checked.set(k.item_id, (checked.get(k.item_id) ?? new Set()).add(k.content_hash));
  }
  const place = new Map(thin.map((c, i) => [c.id, i]));
  const queue = hopeful.filter((q) => !pooled.has(poolIdOf(q.id)))
    .sort((a, b) => Number(made.has(b.id)) - Number(made.has(a.id)) || place.get(a.category_id)! - place.get(b.category_id)!);

  const inCategory = new Map(thin.map((c) => [c.id, { category: c.category, asked: [...c.prompts, ...alsoAsked].map(words), taken: 0 }]));
  const bank = rankedBankSql(await hasShowDrafts(), true);
  // Twice as many as asked for: some may turn out to be held by a show or the league.
  const found: { made: Asked[]; bank: Asked[] } = { made: [], bank: [] };
  const most = { made: wanted * 2, bank: Math.min(wanted, NEW_PER_ROUND) * 2 };
  const kindOf = (id: string) => (made.has(id) ? 'made' : 'bank');
  let read = 0;
  while (read < BANK_ROWS_MOST) {
    const next = queue.filter((q) => found[kindOf(q.id)].length < most[kindOf(q.id)] && inCategory.get(q.category_id)!.taken < NEW_PER_CATEGORY).slice(0, BANK_ROWS_READ);
    if (!next.length) break;
    read += next.length;
    const reading = new Set(next.map((q) => q.id));
    queue.splice(0, queue.length, ...queue.filter((q) => !reading.has(q.id)));
    const rows = new Map((await db<BankRow[]>`
      SELECT q.id, q.category_id, q.difficulty, q.prompt, qp.payload FROM questions q JOIN question_payloads qp ON qp.question_id = q.id
       WHERE q.id = ANY(${[...reading]}::uuid[]) AND ${bank.open}`).map((r) => [r.id, r]));
    for (const { id: bankId } of next) {
      const row = rows.get(bankId);
      const its = row && inCategory.get(row.category_id);
      const candidate = its && its.taken < NEW_PER_CATEGORY ? fromBank(row, its.category) : null;
      const list = found[kindOf(bankId)];
      if (!row || !its || !candidate || list.length >= most[kindOf(bankId)]) continue;
      const id = String(candidate.payload.id);
      const hash = contentHash(candidate.payload);
      // This very version was checked before: not again. Told by what it says, not by when it was edited (an edit's
      // time is when its transaction began, which can be before a round that still saw the old version).
      if (checked.get(id)?.has(hash)) continue;
      if (!letsIn(englishHash(candidate.payload), judged.get(id), made.get(bankId) ?? [])) continue;
      // Not one the pool asks already, nor one a writer handed in for this same round.
      const said = words(row.prompt.en ?? '');
      if (its.asked.some((p) => sameWords(p, said))) continue;
      its.asked.push(said);
      its.taken += 1;
      list.push({ id, hash, order: null, correctIndex: candidate.payload.correctIndex as number, candidate });
    }
  }
  // What the shows and the league hold is slow to read, so only for these few, once a round.
  const some = [...found.made, ...found.bank].map((a) => a.candidate!.bankId!);
  const free = new Set(some.length ? (await db<Array<{ id: string }>>`
    WITH ${bank.held}
    SELECT q.id::text AS id FROM questions q JOIN question_payloads qp ON qp.question_id = q.id WHERE q.id = ANY(${some}::uuid[]) AND ${bank.allowed}`).map((r) => r.id) : []);
  const isFree = (a: Asked) => free.has(a.candidate!.bankId!);
  return { made: found.made.filter(isFree).slice(0, wanted), bank: found.bank.filter(isFree).slice(0, NEW_PER_ROUND) };
}

/** Whether a bank question is still allowed in ranked play and reads exactly as it did when it was checked. */
async function stillInBank(db: Db, bankId: string, category: Record<string, unknown>, hash: string): Promise<boolean> {
  const bank = rankedBankSql(await hasShowDrafts(), true);
  const [row] = await db<BankRow[]>`
    WITH ${bank.held}
    SELECT q.id, q.category_id, q.difficulty, q.prompt, qp.payload
      FROM questions q JOIN question_payloads qp ON qp.question_id = q.id
     WHERE q.id = ${bankId}::uuid AND q.category_id::text = ${String(category.id ?? '')} AND ${bank.allowed}
       -- Held until the question is in the pool: an edit of the bank question waits, then is a new version.
       FOR SHARE OF q, qp`;
  const now = row ? fromBank(row, category) : null;
  return now !== null && contentHash(now.payload) === hash;
}

const DAILY = CHECKERS.map((c) => c.checker);
interface LiveRow { item_id: string; payload: Record<string, unknown>; doubted?: boolean; again?: boolean; listed?: boolean }

/** Each live question's review hash, by the md5 of its stored payload: only a changed row is read again. */
const hashCache = new Map<string, { md5: string; hash: string }>();
/** Nobody is dealt the questions of a topic that was stopped: no check is spent on them. */
const notEnded = (payload: ReturnType<Db>) => sql`${payload}->'category'->>'id' <> ALL(ARRAY(SELECT category_id::text FROM harness.local_topics WHERE state IN ('stopped', 'short')))`;
async function currentHashes(db: Db): Promise<Map<string, string>> {
  const rows = await db<Array<{ item_id: string; m: string }>>`
    SELECT item_id, md5(payload::text) AS m FROM room_pool WHERE game = ${GAME} AND enabled AND payload->'category'->>'id' IS NOT NULL
       AND ${notEnded(db`payload`)}`;
  const stale = rows.filter((r) => hashCache.get(r.item_id)?.md5 !== r.m).map((r) => r.item_id);
  for (let i = 0; i < stale.length; i += 500) {
    const got = await db<Array<{ item_id: string; m: string; payload: Record<string, unknown> }>>`
      SELECT item_id, md5(payload::text) AS m, payload FROM room_pool WHERE game = ${GAME} AND item_id = ANY(${stale.slice(i, i + 500)}::text[])`;
    for (const g of got) hashCache.set(g.item_id, { md5: g.m, hash: contentHash(g.payload) });
  }
  return new Map(rows.map((r) => [r.item_id, hashCache.get(r.item_id)?.hash ?? '']));
}

/** When a daily checker last read each live question as it reads now, in all its languages. */
export async function kickOffChecked(db: Db): Promise<Map<string, Date>> {
  const hashes = await currentHashes(db);
  const rows = await db<Array<{ item_id: string; content_hash: string; at: Date }>>`
    SELECT item_id, content_hash, max(checked_at) AS at FROM content_checks WHERE game = ${GAME} AND checker = ANY(${DAILY}::text[]) GROUP BY 1, 2`;
  return new Map(rows.filter((r) => hashes.get(r.item_id) === r.content_hash).sort((a, b) => a.at.getTime() - b.at.getTime()).map((r) => [r.item_id, r.at]));
}

/**
 * Copies that read differently from their question in the bank, not read by both checkers since that was found: so many a day
 * are asked before others: a right answer that reads differently first, then the other English ones. Nobody corrects them here: the checkers read the copy as it is.
 */
async function listedCopies(db: Db, hashes: ReadonlyMap<string, string>): Promise<Set<string>> {
  const settings = new Map((await db<Array<{ key: string; value: unknown }>>`SELECT key, value FROM harness.policies WHERE key IN ('copies.mode', 'copies.checks_per_day')`).map((p) => [p.key, p.value]));
  if (settings.get('copies.mode') !== 'on') return new Set();
  const [{ n }] = await db<[{ n: number }]>`SELECT count(*)::int AS n FROM harness.content_rounds r, jsonb_array_elements(r.asked) a WHERE r.game = ${GAME} AND a->'listed' = 'true'::jsonb
    AND r.created_at > now() - interval '2 days' AND (r.created_at AT TIME ZONE 'Asia/Tbilisi')::date = (now() AT TIME ZONE 'Asia/Tbilisi')::date`;
  const left = Number(settings.get('copies.checks_per_day') ?? 0) - n;
  if (left <= 0) return new Set();
  const rows = await db<Array<{ item_id: string; content_hash: string }>>`
    SELECT c.item_id, c.content_hash FROM harness.kick_off_copies c JOIN room_pool p ON p.game = ${GAME} AND p.item_id = c.item_id AND p.enabled AND ${notEnded(db`p.payload`)}
     WHERE (c.found IN ('wording', 'texts', 'unclear') OR c.ask) AND (SELECT count(*) FROM content_checks k WHERE k.game = ${GAME} AND k.item_id = c.item_id AND k.checker = ANY(${DAILY}::text[]) AND k.content_hash = c.content_hash AND k.checked_at >= c.found_at) < ${CHECKERS.length}
     ORDER BY c.ask DESC, c.found = 'wording' DESC, 'en' = ANY(c.languages) DESC, c.found_at, c.item_id LIMIT ${left}`;
  return new Set(rows.filter((r) => hashes.get(r.item_id) === r.content_hash).map((r) => r.item_id));
}

/**
 * The live questions of the next round: those a daily checker objected to as they read now, then those nobody or only
 * one has checked as they read now, then the longest since. A person's keep counts only for the version they kept.
 */
async function liveQuestions(db: Db, wanted: number): Promise<LiveRow[]> {
  if (wanted <= 0) return [];
  const hashes = await currentHashes(db);
  type Check = { item_id: string; checker: string; content_hash: string; verdict: string; checked_at: Date };
  const checks = await db<Check[]>`SELECT item_id, checker, content_hash, verdict, checked_at FROM content_checks WHERE game = ${GAME}`;
  const daily = new Set<string>(DAILY);
  const again = new Set(await gptSample(db, GAME));
  const now = new Map<string, Check[]>();
  for (const c of checks) if (hashes.get(c.item_id) === c.content_hash) now.set(c.item_id, [...(now.get(c.item_id) ?? []), c]);
  // When a round last asked each question, whatever came back: a checker that skips it or stays unsure leaves no newer
  // record, and the doubted ones take turns by this (the one asked longest ago first), not by their oldest objection.
  const asked = new Map((await db<Array<{ id: string; at: Date }>>`
    SELECT a->>'id' AS id, max(r.created_at) AS at FROM harness.content_rounds r, jsonb_array_elements(r.asked) AS a
     WHERE r.game = ${GAME} AND r.created_at > now() - interval '90 days' GROUP BY 1`).map((r) => [r.id, r.at.getTime()]));
  const ranked = [...hashes.keys()].flatMap((id) => {
    const cur = now.get(id) ?? [];
    // Kept by a person as it reads now: the round would leave it alone anyway (settle), so it takes no place in one.
    if (cur.some((c) => c.checker === 'person')) return [];
    const against = cur.filter((c) => daily.has(c.checker) && c.verdict !== 'ok' && c.verdict !== 'unsure').map((c) => c.checked_at.getTime());
    const seen = cur.filter((c) => daily.has(c.checker)).map((c) => c.checked_at.getTime());
    return [{ id, objected: against.length > 0, tried: asked.get(id) ?? -1, first: against.length ? Math.min(...against) : 0, few: cur.length < 2, last: seen.length ? Math.max(...seen) : -1, tie: hex(id) }];
  });
  ranked.sort((a, b) => Number(b.objected) - Number(a.objected) || (a.objected ? a.tried - b.tried : 0) || a.first - b.first || Number(again.has(b.id)) - Number(again.has(a.id))
    || Number(b.few) - Number(a.few) || a.last - b.last || (a.tie < b.tie ? -1 : 1));
  // The doubted ones are asked again on purpose, so they say nothing about the checkers: at most so many of them that
  // enough others are left to tell a checker gone wrong (trouble() judges by the others only).
  // RECHECKS_PER_ROUND always (the round kept those places for them), more only while enough others are left.
  const most = Math.max(Math.min(RECHECKS_PER_ROUND, wanted), wanted - ENOUGH_TO_JUDGE);
  const doubted = ranked.filter((r) => r.objected).slice(0, most);
  // Those on the list are picked too, not drawn: they share the places of the doubted ones.
  const onList = await listedCopies(db, hashes);
  const listed = ranked.filter((r) => !r.objected && onList.has(r.id)).slice(0, most - doubted.length);
  const isListed = new Set(listed.map((r) => r.id));
  const picked = [...doubted, ...listed, ...ranked.filter((r) => !r.objected && !isListed.has(r.id))];
  const isDoubted = new Set(doubted.map((r) => r.id));
  // Read again as they are now: one switched off or changed since the hashes were taken is left for another day.
  const ids = picked.slice(0, wanted * 2).map((r) => r.id);
  const rows = (await db<Array<LiveRow & { enabled: boolean }>>`SELECT item_id, payload, enabled FROM room_pool WHERE game = ${GAME} AND item_id = ANY(${ids}::text[])`)
    .filter((r) => r.enabled && contentHash(r.payload) === hashes.get(r.item_id));
  const order = new Map(ids.map((id, i) => [id, i]));
  return rows.sort((a, b) => order.get(a.item_id)! - order.get(b.item_id)!).slice(0, wanted).map(({ item_id, payload }) => ({ item_id, payload, doubted: isDoubted.has(item_id), again: again.has(item_id), listed: isListed.has(item_id) }));
}

// ── a round ────────────────────────────────────────────────────────────────

/** Pure: what a checker is given about one question. Never our answer: not the right option, not our number. */
export function shown(asked: Asked, payload: Record<string, unknown>, category: string) {
  const en = (v: unknown) => String((v as Text | undefined)?.en ?? '');
  const options = payload.options as Text[]; const unit = payload.unit as Text | undefined;
  // A language it is not (wholly) written in is left out: "undefined" would read as a wrong translation.
  const written = (l: string) => [payload.prompt as Text, ...(asked.order ? options : [])].every((t) => t[l]?.trim());
  const otherLanguages = Object.fromEntries(ROOM_LOCALES.filter((l) => l !== 'en' && written(l)).map((l) => [l,
    [(payload.prompt as Text)[l], ...(asked.order ? asked.order.map((o, i) => `${LETTERS[i]}: ${options[o]![l]}`) : unit?.[l] ? [unit[l]] : [])].join(' | ')]));
  return asked.order
    ? { id: asked.id, category, question: en(payload.prompt), options: Object.fromEntries(asked.order.map((o, i) => [LETTERS[i], en(options[o])])), otherLanguages }
    : { id: asked.id, category, numberQuestion: en(payload.prompt), unit: en(payload.unit) || undefined, decimals: asked.precision ?? 0, otherLanguages };
}

async function policy<T>(db: Db, name: 'on' | 'per_day', fallback: T): Promise<T> {
  const [row] = await db<Array<{ value: T }>>`SELECT value FROM harness.policies WHERE key = ${`content_check.${GAME}.${name}`}`;
  return row?.value ?? fallback;
}

/** Orders the next round, when the check is on, none is open and the day's number is not reached. */
async function startRound(): Promise<boolean> {
  return sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await tx`SELECT pg_advisory_xact_lock(hashtext('harness_content_round'))`;
    if (!(await policy(tx, 'on', false))) return false;
    const perDay = Number(await policy(tx, 'per_day', 100)) || 0;
    const [state] = await tx<Array<{ open: boolean; today: number }>>`
      SELECT coalesce(bool_or(status = 'checking'), false) AS open,
             coalesce(sum(jsonb_array_length(asked)) FILTER (WHERE (created_at AT TIME ZONE 'Asia/Tbilisi')::date = (now() AT TIME ZONE 'Asia/Tbilisi')::date), 0)::int AS today
        FROM harness.content_rounds WHERE game = ${GAME} AND (status = 'checking' OR created_at > now() - interval '2 days')`;
    if (state!.open || state!.today >= perDay) return false;
    const agents = await tx<Array<{ slug: string; status: string }>>`SELECT slug, status FROM harness.agents WHERE slug = ANY(${CHECKERS.map((c) => c.slug)}::text[])`;
    if (agents.filter((a) => a.status === 'active').length < CHECKERS.length) return false;

    const size = Math.min(PER_ROUND, perDay - state!.today);
    // Enough questions already live stay in every round, or a checker gone wrong could not be told apart (trouble()).
    // New questions never take the places kept for rechecks (liveQuestions fills them, or live ones when none wait).
    const room = roomForNew(size);
    const written = (await writerTables(tx))
      ? await writtenQuestions(tx, Math.min(room, await writtenPerRound(tx as never))) : [];
    const free = room - written.length;
    const waiting = await pendingQuestions(tx, Math.min(NEW_PER_ROUND, free));
    const found = await newQuestions(tx, free, [...written, ...waiting].map((a) => String((a.candidate!.payload.prompt as Record<string, string> | undefined)?.en ?? '')));
    // What the agents wrote for Kick Off goes first, then what waits in the pool, then what the bank had before.
    const made = found.made.slice(0, free - Math.min(PENDING_KEPT, waiting.length));
    const pending = waiting.slice(0, free - made.length);
    const old = found.bank.slice(0, Math.min(NEW_PER_ROUND, free - made.length - pending.length));
    const fresh = [...written, ...made, ...pending, ...old];
    const live = await liveQuestions(tx, size - fresh.length);
    if (live.length + fresh.length === 0) return false;
    const salt = String(Date.now());
    const names = new Map((await tx<Array<{ id: string; name: string }>>`
      SELECT DISTINCT ON (1) payload->'category'->>'id' AS id, payload->'category'->'name'->>'en' AS name FROM room_pool
       WHERE game = ${GAME} AND tags @> ARRAY['mcq']::text[] ORDER BY 1`).map((r) => [r.id, r.name]));
    const asked: Asked[] = [
      ...live.map((r) => {
        const mcq = Array.isArray(r.payload.options);
        return { id: r.item_id, hash: contentHash(r.payload), doubted: r.doubted ?? false, ...(r.again ? { again: true } : {}), ...(r.listed ? { listed: true } : {}), order: mcq ? optionOrder(r.item_id, salt) : null, correctIndex: mcq ? Number(r.payload.correctIndex) : null, value: mcq ? null : Number(r.payload.value), precision: mcq ? null : Number(r.payload.precision ?? 0) };
      }),
      ...fresh.map((a) => ({ ...a, order: a.candidate!.tag === 'stat' ? null : optionOrder(a.id, salt) })),
    ];
    const payloads = new Map([...live.map((r) => [r.item_id, r.payload] as const), ...fresh.map((a) => [a.id, a.candidate!.payload] as const)]);
    const questions = asked.map((a) => {
      const payload = payloads.get(a.id)!;
      const its = payload.category as { id: string; name?: Text };
      return shown(a, payload, names.get(its.id) ?? its.name?.en ?? '');
    });
    const [round] = await tx<Array<{ id: string; number: number }>>`INSERT INTO harness.content_rounds (game, asked) VALUES (${GAME}, ${sql.json(asked as never)}) RETURNING id, number`;
    for (const c of CHECKERS) {
      await tx`INSERT INTO harness.jobs (kind, agent_slug, content_round_id, priority, input)
        VALUES ('content_check', ${c.slug}, ${round!.id}, 4, ${sql.json({ checker: c.checker, today: new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Tbilisi' }), questions } as never)})`;
    }
    await tx`INSERT INTO harness.events (type, level, message) VALUES ('content_check', 'info', ${`Kick Off check ${round!.number}: ${live.length} questions and ${fresh.length} new ones (${written.length} written) given to two checkers`})`;
    return true;
  });
}

interface Round { id: string; number: number; asked: Asked[]; old: boolean }

/** Written questions of a round that did not decide them wait for the next one. */
const writerTables = async (db: Db) => (await db<Array<{ ok: boolean }>>`SELECT to_regclass('harness.content_write_items') IS NOT NULL AS ok`)[0]?.ok === true;

async function releaseWritten(tx: Db, round: Round): Promise<void> {
  const ids = round.asked.filter((a) => a.candidate?.written).map((a) => a.id);
  // With the writer rolled back there is nothing to hand back.
  if (ids.length === 0 || !(await writerTables(tx))) return;
  // One that got into the pool meanwhile (by hand, by a load, under any id) is not asked again; nor one whose request
  // was closed meanwhile (it would otherwise come back round after round with nobody waiting for it).
  await tx`UPDATE harness.content_write_items w SET status = CASE WHEN d.dup OR d.closed THEN 'turned_down' ELSE 'waiting' END,
             note = CASE WHEN d.dup THEN 'Already in the pool' WHEN d.closed THEN 'Its request was closed' ELSE w.note END,
             decided_at = CASE WHEN d.dup OR d.closed THEN now() ELSE w.decided_at END
    FROM (SELECT x.game, x.item_id, EXISTS (SELECT 1 FROM room_pool p WHERE p.game = x.game AND (p.item_id = x.item_id OR p.fingerprint = x.fingerprint
                 OR lower(p.payload->'prompt'->>'en') = lower(x.payload->'prompt'->>'en'))) AS dup,
                 NOT EXISTS (SELECT 1 FROM harness.content_write_requests r WHERE r.id = x.request_id AND r.status = 'checking') AS closed
            FROM harness.content_write_items x WHERE x.game = ${GAME} AND x.item_id = ANY(${ids}::text[])) d
    WHERE d.game = w.game AND d.item_id = w.item_id AND w.game = ${GAME} AND w.status = 'asked' AND w.item_id = ANY(${ids}::text[])`;
  await settleRequests(tx);
}

/** Closes a round that decides nothing: its questions come up again. */
async function giveUp(tx: Db, round: Round, error: string, status: 'failed' | 'held' = 'failed', result: object | null = null): Promise<void> {
  await tx`UPDATE harness.jobs SET status = 'cancelled', finished_at = now(), error = 'the round was given up', lease_owner = NULL, lease_token = NULL, lease_until = NULL
    WHERE content_round_id = ${round.id} AND status IN ('queued', 'running')`;
  await tx`UPDATE harness.content_rounds SET status = ${status}, error = ${error.slice(0, 500)}, result = ${result ? sql.json(result as never) : null}, finished_at = now() WHERE id = ${round.id}`;
  await releaseWritten(tx, round);
  await tx`INSERT INTO harness.events (type, level, message) VALUES ('content_check', 'warn', ${`Kick Off check ${round.number} changed nothing: ${error}`.slice(0, 1000)})`;
}

/** A category that now has too few leaves the draft by itself; a person should hear of it. `off`: the copies just switched off. */
export async function warnThin(tx: Db, off: readonly string[]): Promise<void> {
  if (off.length === 0) return;
  const thin = await tx<Array<{ name: string; mcq: number; stat: number }>>`
    SELECT max(payload->'category'->'name'->>'en') AS name, (count(*) FILTER (WHERE tags @> ARRAY['mcq']::text[]))::int AS mcq, (count(*) FILTER (WHERE tags @> ARRAY['stat']::text[]))::int AS stat
      FROM room_pool WHERE game = ${GAME} AND enabled
       AND payload->'category'->>'id' IN (SELECT payload->'category'->>'id' FROM room_pool WHERE game = ${GAME} AND item_id = ANY(${off as string[]}::text[]))
     GROUP BY payload->'category'->>'id' HAVING count(*) FILTER (WHERE tags @> ARRAY['mcq']::text[]) < ${ZONE_PICKABLE_MIN} OR count(*) FILTER (WHERE tags @> ARRAY['stat']::text[]) < ${ZONE_PICKABLE_STATS_MIN}`;
  for (const c of thin) {
    await tx`INSERT INTO harness.events (type, level, message) VALUES ('content_check', 'warn', ${`Kick Off: ${c.name} is out of the draft, it has ${c.mcq} questions (needs ${ZONE_PICKABLE_MIN}) and ${c.stat} number questions (needs ${ZONE_PICKABLE_STATS_MIN})`})`;
  }
}

/** Those of these Kick Off copies whose question is not in the games now, or not in the bank any more. (A copy's id is made from its question's: the ids of the bank are read once, for all of them.) */
async function questionsOff(tx: Db, copies: ReadonlyArray<{ id: string; payload: Record<string, unknown> }>): Promise<Set<string>> {
  const rows = await tx<Array<{ item_id: string; status: string }>>`SELECT m.item_id, m.status FROM (SELECT status, unnest(ARRAY[${kickOffPoolId(sql`id`)}, ${kickOffStatPoolId(sql`id`)}]) AS item_id FROM questions) m WHERE m.item_id = ANY(${copies.map((c) => c.id)}::text[])`;
  const status = new Map(rows.map((r) => [r.item_id, r.status]));
  return new Set(copies.filter((c) => (status.get(c.id) ?? (isBankCopy(c.id, c.payload) ? 'deleted' : 'published')) !== 'published').map((c) => c.id));
}

/** Compares both checkers' answers with ours and carries out what follows, all of it or none. */
async function settle(round: Round): Promise<void> {
  await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    // The rounds' own lock first, as starting a round and switching the check do: a hold this round puts on the check
    // and a new round being started never cross.
    await tx`SELECT pg_advisory_xact_lock(hashtext('harness_content_round'))`;
    const [still] = await tx<Array<{ id: string }>>`SELECT id FROM harness.content_rounds WHERE id = ${round.id} AND status = 'checking' FOR UPDATE`;
    if (!still) return;
    // The show pack builder's lock: a bank question it takes for a show meanwhile is not added here as well (it takes
    // this lock with try, so it only waits for its next turn). Weekend League's allocation lock likewise: its automatic
    // draw skips Kick Off's pool, and a draw committed first is seen by stillInBank.
    await tx`SELECT pg_advisory_xact_lock(hashtext('harness_show_pack_build'))`;
    await tx`SELECT pg_advisory_xact_lock(hashtext('wl_content_allocation'))`;
    // Every Kick Off publisher takes this lock before any pool row (the one-live-copy trigger takes it too): no deadlock.
    await tx`SELECT pg_advisory_xact_lock(hashtext(${ZONE_PUBLISH_LOCK}))`;
    if (!(await policy(tx, 'on', false))) return giveUp(tx, round, 'the daily check was switched off while this round was under way');
    const answers = await tx<Array<{ checker: string; model: string | null; items: Answer[] }>>`SELECT checker, model, items FROM harness.content_round_answers WHERE round_id = ${round.id} ORDER BY checker`;
    if (answers.length < CHECKERS.length) {
      const [dead] = await tx<Array<{ error: string | null }>>`SELECT error FROM harness.jobs WHERE content_round_id = ${round.id} AND status IN ('failed', 'cancelled') LIMIT 1`;
      if (dead || round.old) await giveUp(tx, round, dead ? dead.error ?? 'a checker gave up' : `no answer after ${GIVE_UP_HOURS} hours`);
      return;
    }
    const family = pairTrouble(answers);
    if (family) return giveUp(tx, round, family);
    const ids = round.asked.map((a) => a.id);
    const rows = await tx<Array<{ item_id: string; enabled: boolean; payload: Record<string, unknown> }>>`
      SELECT item_id, enabled, payload FROM room_pool WHERE game = ${GAME} AND item_id = ANY(${ids}::text[]) ORDER BY item_id FOR UPDATE`;
    const pool = new Map(rows.map((r) => [r.item_id, r]));
    const before = await tx<Array<{ item_id: string; checker: string; verdict: CheckVerdict; content_hash: string }>>`
      SELECT item_id, checker, verdict, content_hash FROM content_checks WHERE game = ${GAME} AND item_id = ANY(${ids}::text[]) AND checker = ANY(${[...DAILY, 'person']}::text[])`;
    const now = new Map(round.asked.map((a) => [a.id, before.filter((b) => b.item_id === a.id && b.content_hash === a.hash)]));
    const by = answers.map((a) => ({ checker: a.checker, model: a.model, of: new Map(a.items.map((i) => [i.id, i])) }));
    let skipped = 0;
    let results = round.asked.flatMap((asked) => {
      const row = pool.get(asked.id);
      // Switched off, rewritten or added by someone while it was being checked: the answers are about something else.
      // Switched on by a person meanwhile: theirs is the last word.
      // Waiting in the pool (switched off): only while it still is, unchanged.
      if (asked.candidate?.pooled ? !row || row.enabled || contentHash(row.payload) !== asked.hash || now.get(asked.id)!.some((b) => b.checker === 'person')
        : asked.candidate ? row : !row?.enabled || contentHash(row.payload) !== asked.hash || now.get(asked.id)!.some((b) => b.checker === 'person')) return [];
      // Left out by a checker: not an opinion. It comes up again.
      if (by.some((b) => !b.of.has(asked.id))) { if (drawn(asked)) skipped += 1; return []; }
      const judged = by.map((b) => ({ checker: b.checker, model: b.model, ...judgeWithEvidence(asked, b.of.get(asked.id)) }));
      return [{ asked, judged, outcome: decide(judged, { candidate: Boolean(asked.candidate) }), turnedDownWhy: undefined as string | undefined }];
    });
    const count = (o: Outcome) => results.filter((r) => r.outcome === o).length;
    const tally = () => ({ confirmed: count('confirmed'), switchedOff: count('switchedOff'), secondLook: count('secondLook'), added: count('added'), turnedDown: count('turnedDown') });
    // Judged by the live questions drawn as they come, not the doubted ones asked again on purpose.
    const ordinary = results.filter((r) => drawn(r.asked));
    // A second Claude in Codex's place says nothing about Codex: such a round is judged alone and not kept for later ones.
    const score = standsIn(answers) ? undefined : scoreOf(ordinary);
    const bad = trouble(ordinary, skipped, score ? await scoresBefore(tx, GAME) : []);
    // Many objections, too few to say whose fault: nothing goes off, and no new question is decided by it. Those come up again.
    if (bad?.careful) results = results.filter((r) => !r.asked.candidate);
    else if (bad) {
      if (bad.hold) await tx`UPDATE harness.policies SET value = 'false'::jsonb, updated_at = now() WHERE key = ${`content_check.${GAME}.on`}`;
      return giveUp(tx, round, bad.hold ? `${bad.why}. Nothing was changed and the daily check was switched off: look at the checkers first` : bad.why, bad.hold ? 'held' : 'failed', tally());
    }
    const [{ n: offToday } = { n: 0 }] = await tx<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM content_changes WHERE game = ${GAME} AND actor = 'daily check' AND action = 'switched_off'
         AND (at AT TIME ZONE 'Asia/Tbilisi')::date = (now() AT TIME ZONE 'Asia/Tbilisi')::date`;
    for (const r of results.filter((x) => x.outcome === 'switchedOff').slice(Math.max(0, OFF_PER_DAY - offToday))) r.outcome = 'secondLook';
    // Too few questions drawn as they come to tell a checker gone wrong from bad questions: nothing goes off this round.
    if (bad?.careful || ordinary.length < ENOUGH_TO_JUDGE) {
      for (const r of results) if (r.outcome === 'switchedOff') r.outcome = 'secondLook';
    }
    // A second Claude neither takes a live question off nor takes back what Codex said against it.
    const standing = standsIn(answers);
    const heldAgainst = (id: string) => now.get(id)!.some((b) => b.checker === 'codex' && objects(b.verdict));
    if (standing) for (const r of results) if (r.outcome === 'switchedOff' || (r.outcome === 'confirmed' && heldAgainst(r.asked.id))) r.outcome = 'secondLook';
    // Before anything goes live: every record of this version, read under the publish lock (a blind re-check or an
    // objection loaded while the round was out counts), judged by the one rule the pool load and HQ use.
    const lets = async (asked: Asked) => {
      const checks = await tx<Array<{ checker: string; content_hash: string; verdict: string; review_run: string | null; checked_at: Date }>>`
        SELECT checker, content_hash, verdict, review_run, checked_at FROM content_checks WHERE game = ${GAME} AND item_id = ${asked.id} AND content_hash = ${asked.hash}`;
      return loadable(checks, asked.hash, asked.candidate?.tag === 'stat' || typeof asked.value === 'number' ? 'stat' : 'mcq');
    };
    const LET_DOWN = 'Its other review records do not let it in (an objection, or a newer re-check that was not sure)';
    const actor = async (reason: string) => { await tx`SELECT set_config('quizball.content_actor', 'daily check', true), set_config('quizball.content_reason', ${reason}, true)`; };
    // A show or a weekend may have taken one meanwhile (their locks are held): it stays out.
    const held = await heldElsewhere(tx as never, results.filter((r) => r.outcome === 'added' && r.asked.candidate).map((r) => ({ item_id: r.asked.id, prompt: r.asked.candidate!.payload.prompt })));
    const HELD = 'A show or a Weekend League holds it now';
    // The quality judge may have read it, or read it again, while the round was out.
    const adding = results.filter((r) => r.outcome === 'added').map((r) => r.asked);
    const judgedNow = await judgements(tx, adding.map((a) => a.id));
    const made = await madeByTheRules(tx, adding.flatMap((a) => a.candidate?.bankId ?? []));
    const goodEnough = ({ id, candidate }: Asked) => {
      const now = englishHash(candidate!.payload); const j = judgedNow.get(id);
      return candidate!.bankId ? letsIn(now, j, made.get(candidate!.bankId) ?? []) : j?.text_hash !== now || j.verdict === 'good';
    };
    const POOR = 'The quality judge does not call it good as it reads now';
    let writerLeft: boolean | undefined;
    let offInBank: Set<string> | undefined;
    for (const r of results) {
      // Turned down for its quality alone: no check is kept, so a better judgement later brings it back.
      const poor = r.outcome === 'added' && !goodEnough(r.asked);
      for (const j of poor ? [] : r.judged) {
        // Dated when the round drew the question: a version edited while it was out (after the draw) is newer than its
        // check, so it comes back as a new version.
        // "Could not confirm it" does not take back what the same checker found last time.
        if (j.verdict === 'unsure' && now.get(r.asked.id)!.some((b) => b.checker === j.checker && objects(b.verdict))) continue;
        if (standing && j.checker === 'codex' && heldAgainst(r.asked.id)) continue;
        await tx`
          INSERT INTO content_checks (game, item_id, checker, model, content_hash, verdict, how, note, source_url, checked_at, review_run)
          SELECT ${GAME}, ${r.asked.id}, ${j.checker}, ${j.model}, ${r.asked.hash}, ${j.verdict}, ${j.how}, ${j.note}, ${j.url}, cr.created_at,
                 to_char(cr.created_at AT TIME ZONE 'UTC', 'YYYYMMDD"T"HH24MISS"Z"') || '-d' || replace(cr.id::text, '-', '')
            FROM harness.content_rounds cr WHERE cr.id = ${round.id}
          ON CONFLICT (game, item_id, checker) DO UPDATE SET model = EXCLUDED.model, content_hash = EXCLUDED.content_hash, verdict = EXCLUDED.verdict,
            how = EXCLUDED.how, note = EXCLUDED.note, source_url = EXCLUDED.source_url, checked_at = EXCLUDED.checked_at, review_run = EXCLUDED.review_run`;
      }
      if (r.outcome === 'switchedOff') {
        await actor(reasonOf(r.judged));
        await tx`UPDATE room_pool SET enabled = false, updated_at = now() WHERE game = ${GAME} AND item_id = ${r.asked.id}`;
      } else if (r.outcome === 'added' && r.asked.candidate?.pooled) {
        await actor('Waiting in the pool since its load, both checkers agree with it');
        // Still waiting, this very version (a load or a person may have taken it off the list meanwhile), and nobody has
        // objected to it since (a blind re-check loaded meanwhile, any reviewer): read under the publish lock.
        const [waiting] = await tx`SELECT 1 FROM content_pending WHERE game = ${GAME} AND item_id = ${r.asked.id} AND content_hash = ${r.asked.hash}`;
        const [objected] = await tx`SELECT 1 FROM content_checks WHERE game = ${GAME} AND item_id = ${r.asked.id} AND content_hash = ${r.asked.hash}
          AND (checker = 'person' OR verdict NOT IN ('ok', 'unsure')) AND NOT (checker = ANY(${[...DAILY]}::text[]))`;
        const [twin] = await tx`SELECT 1 FROM room_pool WHERE game = ${GAME} AND enabled AND item_id <> ${r.asked.id}
          AND zone_prompt_key(payload->'prompt'->>'en') = zone_prompt_key(${String((r.asked.candidate.payload.prompt as Record<string, unknown> | undefined)?.en ?? '')})`;
        // Its question is off, whoever took it off: a load of the pool may have put the copy on the list again.
        if ((offInBank ??= await questionsOff(tx, results.flatMap((x) => (x.asked.candidate?.pooled ? [{ id: x.asked.id, payload: x.asked.candidate.payload }] : [])))).has(r.asked.id)) r.turnedDownWhy = 'Its question was taken out of the games';
        else if (!waiting) r.turnedDownWhy = 'No longer waiting for the daily check (taken out of the pool load, or decided by a person)';
        else if (held.has(r.asked.id)) r.turnedDownWhy = HELD;
        else if (objected) r.turnedDownWhy = 'A reviewer objected to it meanwhile';
        else if (twin) r.turnedDownWhy = 'A live question already asks the same';
        else if (poor) r.turnedDownWhy = POOR;
        else if (!(await lets(r.asked))) r.turnedDownWhy = LET_DOWN;
        else await tx`UPDATE room_pool SET enabled = true, updated_at = now() WHERE game = ${GAME} AND item_id = ${r.asked.id} AND NOT enabled`;
      } else if (r.outcome === 'added') {
        const c = r.asked.candidate!;
        await actor(c.written ? 'Written for HQ, both checkers agree with its answer' : 'New question from the bank, both checkers agree with its answer');
        const [twin] = await tx`SELECT 1 FROM room_pool WHERE game = ${GAME} AND enabled AND zone_prompt_key(payload->'prompt'->>'en') = zone_prompt_key(${String((c.payload.prompt as Record<string, unknown> | undefined)?.en ?? '')})`;
        // From the bank: only if the bank still has it, still allowed in ranked play, and word for word as checked.
        const gone = !twin && (held.has(r.asked.id) || (c.bankId ? !(await stillInBank(tx, c.bankId, c.payload.category as Record<string, unknown>, r.asked.hash)) : false));
        if (gone) r.turnedDownWhy = held.has(r.asked.id) ? HELD : 'The bank question changed or was withdrawn while it was checked';
        const refused = !twin && !gone && (poor || !(await lets(r.asked)));
        if (refused) r.turnedDownWhy = poor ? POOR : LET_DOWN;
        const put = twin || gone || refused ? [] : await tx`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, enabled, tags)
          VALUES (${GAME}, ${r.asked.id}, ${c.difficulty}, ${c.fingerprint}, ${sql.json(c.payload as never)}, true, ARRAY[${c.tag ?? 'mcq'}]::text[]) ON CONFLICT DO NOTHING RETURNING item_id`;
        if (twin) r.turnedDownWhy = 'A live question already asks the same';
        else if (!gone && !refused && put.length === 0) r.turnedDownWhy = 'Already in the pool';
      }
      if (r.asked.candidate?.written && (writerLeft ??= await writerTables(tx))) {
        const added = r.outcome === 'added' && !r.turnedDownWhy;
        await tx`UPDATE harness.content_write_items SET status = ${added ? 'added' : 'turned_down'}, note = ${added ? null : r.turnedDownWhy ?? reasonOf(r.judged)}, decided_at = now()
          WHERE game = ${GAME} AND item_id = ${r.asked.id}`;
      }
      if (r.turnedDownWhy) r.outcome = 'turnedDown';
      // Asked once per version: decided either way, it is off the list (its checks say why).
      if (r.asked.candidate?.pooled) await tx`DELETE FROM content_pending WHERE game = ${GAME} AND item_id = ${r.asked.id} AND content_hash = ${r.asked.hash}`;
    }
    const result = { ...tally(), ...(score ? { score } : {}), ...(bad ? { careful: bad.why } : {}) };
    await warnThin(tx, results.filter((r) => r.outcome === 'switchedOff').map((r) => r.asked.id));
    await tx`UPDATE harness.content_rounds SET status = 'done', result = ${sql.json(result as never)}, finished_at = now() WHERE id = ${round.id}`;
    await releaseWritten(tx, round);
    await tx`INSERT INTO harness.events (type, level, message) VALUES ('content_check', ${result.switchedOff ? 'warn' : 'info'},
      ${`Kick Off check ${round.number}: ${result.confirmed} confirmed, ${result.switchedOff} switched off, ${result.added} added, ${result.secondLook} to look at again`})`;
  });
  zoneCategoryCatalog.forget();
}

async function settleOpen(): Promise<void> {
  const open = await sql<Round[]>`
    SELECT id, number, asked, created_at < now() - make_interval(hours => ${GIVE_UP_HOURS}) AS old FROM harness.content_rounds WHERE game = ${GAME} AND status = 'checking'`;
  for (const round of open) {
    try { await settle(round); } catch (err) {
      logger.warn({ err, round: round.number }, 'Content check round not settled');
      // One that can never be settled must not block every later round.
      // Same lock order as settle (round first), and only a round still open: another replica may have settled it.
      if (round.old) await sql.begin(async (t) => {
        const tx = t as unknown as Db;
        const [still] = await tx<Array<{ id: string }>>`SELECT id FROM harness.content_rounds WHERE id = ${round.id} AND status = 'checking' FOR UPDATE`;
        if (still) await giveUp(tx, round, 'it could not be settled');
      }).catch((e: unknown) => logger.warn({ err: e, round: round.number }, 'Content check round not given up'));
    }
  }
}

export const contentCare = {
  /** The loop's step: settles what is answered (or given up), then orders the next round. */
  async runDue(): Promise<void> {
    await settleOpen();
    await startRound();
    await sql`DELETE FROM harness.content_rounds WHERE game = ${GAME} AND status <> 'checking' AND created_at < now() - make_interval(days => ${KEEP_DAYS})`;
  },

  async switchOn(on: boolean, by: string): Promise<{ on: boolean }> {
    // Under the locks a round's start (round) and its settling (publish) hold while they read the switch: neither can
    // read "on", then carry on after this has switched it off.
    // Switched off, the round under way is closed in the same transaction, with nothing changed: switching back on
    // meanwhile cannot let it publish. Its row is locked before the publish lock, as settle() does.
    await sql.begin(async (t) => {
      const tx = t as unknown as Db;
      await tx`SELECT pg_advisory_xact_lock(hashtext('harness_content_round'))`;
      const open = on ? [] : await tx<Round[]>`
        SELECT id, number, asked, false AS old FROM harness.content_rounds WHERE game = ${GAME} AND status = 'checking' ORDER BY id FOR UPDATE`;
      await tx`SELECT pg_advisory_xact_lock(hashtext(${ZONE_PUBLISH_LOCK}))`;
      await tx`INSERT INTO harness.policies (key, value, note) VALUES (${`content_check.${GAME}.on`}, ${sql.json(on as never)}, 'Kick Off: whether questions are checked again every day.')
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
      for (const round of open) await giveUp(tx, round, 'the daily check was switched off while this round was under way');
      await tx`INSERT INTO harness.events (type, level, message) VALUES ('content_check', 'info', ${`Kick Off daily check switched ${on ? 'on' : 'off'} by ${by}`.slice(0, 1000)})`;
    });
    return { on };
  },

  /** For HQ: how the daily check stands and what it did, newest first. */
  async status() {
    const [on, perDay, ready, agents, rounds, days, changes] = await Promise.all([
      policy(sql, 'on', false), policy(sql, 'per_day', 100), checkReady(),
      sql<Array<{ slug: string; name: string; model: string; status: string }>>`SELECT slug, name, model, status FROM harness.agents WHERE slug = ANY(${CHECKERS.map((c) => c.slug)}::text[]) ORDER BY slug`,
      sql<Array<{ number: number; status: string; size: number; result: Record<Outcome, number> | null; error: string | null; created_at: Date }>>`
        SELECT number, status, jsonb_array_length(asked) AS size, result, error, created_at FROM harness.content_rounds WHERE game = ${GAME} ORDER BY created_at DESC LIMIT 12`,
      sql<Array<{ day: string; action: string; n: number }>>`
        SELECT to_char(at AT TIME ZONE 'Asia/Tbilisi', 'YYYY-MM-DD') AS day, action, count(*)::int AS n FROM content_changes
         WHERE game = ${GAME} AND at > now() - interval '30 days' GROUP BY 1, 2 ORDER BY 1 DESC`,
      sql<Array<{ item_id: string; action: string; actor: string | null; reason: string | null; at: Date; prompt: string | null; category_id: string | null }>>`
        SELECT c.item_id, c.action, c.actor, c.reason, c.at, p.payload->'prompt'->>'en' AS prompt, p.payload->'category'->>'id' AS category_id
          FROM (SELECT * FROM content_changes WHERE game = ${GAME} AND actor IS NOT NULL AND actor <> 'content load' ORDER BY at DESC LIMIT 40) c
          LEFT JOIN room_pool p ON p.game = ${GAME} AND p.item_id = c.item_id ORDER BY c.at DESC`,
    ]);
    const perDayOut = new Map<string, Record<string, number>>();
    for (const d of days) perDayOut.set(d.day, { ...perDayOut.get(d.day), [d.action]: d.n });
    return {
      on, perDay: Number(perDay), agents,
      // Why it is not running, when switched on (production only, an agent or the agents paused); null when it runs.
      notRunning: on && !ready.ready ? ready.why : null,
      rounds: rounds.map((r) => ({ number: r.number, status: r.status, size: r.size, result: r.result, error: r.error, at: r.created_at.toISOString() })),
      days: [...perDayOut].map(([day, actions]) => ({ day, ...actions })),
      changes: changes.map((c) => ({ id: c.item_id, action: c.action, actor: c.actor, reason: c.reason, at: c.at.toISOString(), prompt: c.prompt, categoryId: c.category_id })),
    };
  },
};
