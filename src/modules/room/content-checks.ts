import { createHash } from 'node:crypto';
import { sql } from '../../db/index.js';

/**
 * Who checked a question of a room game and what they found (content_checks), and every change to the pool
 * (content_changes, written by a trigger). Checkers answer without seeing our answer; code compares.
 */
export const CHECK_VERDICTS = ['ok', 'wrong', 'other_answer', 'ambiguous', 'stale', 'off_category', 'weak', 'translation', 'unsure'] as const;
export type CheckVerdict = (typeof CHECK_VERDICTS)[number];
export interface ContentCheck { checker: string; model: string | null; verdict: CheckVerdict; how: 'known' | 'web' | 'unsure'; note: string | null; url: string | null; at: string; run?: string | null }
interface CheckRow { item_id: string; checker: string; model: string | null; content_hash: string; verdict: CheckVerdict; how: ContentCheck['how']; note: string | null; source_url: string | null; checked_at: Date; review_run: string | null }

const HASHED = ['en', 'ka', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'] as const;
const all = (v: unknown) => HASHED.map((l) => (v && typeof v === 'object' ? String((v as Record<string, unknown>)[l] ?? '') : ''));

/**
 * What was checked: the question and its options in every language players see, our answer, the unit, the category
 * and, when not 0, the precision a number is scored to.
 * A question changed since, a translation included, has another hash: its old checks no longer count. The private
 * pipeline computes the same (kickoff/assemble.py content_hash).
 */
export function contentHash(payload: Record<string, unknown>): string {
  const options = Array.isArray(payload.options) ? payload.options.map(all) : [];
  const category = (payload.category as { id?: unknown } | undefined)?.id ?? null;
  // How close a number has to be counts too, when it is not the whole number (0, every question so far): written only
  // then, so every check of a whole-number question keeps its hash.
  const precision = Number(payload.precision ?? 0);
  return createHash('md5').update(JSON.stringify(['v2', all(payload.prompt), options, payload.correctIndex ?? null, payload.value ?? null, payload.unit ? all(payload.unit) : null, category,
    ...(precision ? [precision] : [])])).digest('hex');
}

/** What a player chooses between, in its order, and which one is right. People's answers are kept by the place of an option: once this is another text, they say nothing any more. */
export function choicesOf(payload: Record<string, unknown>): string {
  return JSON.stringify([payload.correctIndex, (payload.options as Array<Record<string, string>> | undefined)?.map((o) => o.en)]);
}

/**
 * What a quality judgement is about: the question, its options and its answer in English, as players would read them.
 * Another wording is another question to judge; a corrected translation is not.
 */
export function englishHash(payload: Record<string, unknown>): string {
  const en = (v: unknown) => String((v as { en?: unknown } | null | undefined)?.en ?? '').normalize('NFC').trim();
  const options = Array.isArray(payload.options) ? payload.options.map(en) : [];
  return createHash('md5').update(JSON.stringify([en(payload.prompt), options, payload.correctIndex ?? null, payload.value ?? null])).digest('hex');
}

/**
 * The AI reviewers whose word lets a question load, by model family: the first review (four-option answers blind), the
 * daily check, the blind re-check, and `gpt-pages`: the question line's fact checker, which proved a bank question on web
 * pages before it went live there (it saw our answer, so it stands only beside one that did not), and the three
 * `…-number`: a number question answered without seeing our number. `person` is HQ's own and never imported.
 */
export const CHECKER_FAMILY: Readonly<Record<string, string>> = {
  fable: 'claude', neon: 'gemini', codex: 'openai', claude: 'claude', 'astra-blind': 'openai', 'opus-blind': 'claude', 'gpt-pages': 'openai',
  'claude-number': 'claude', 'gemini-number': 'gemini', 'gpt-number': 'openai',
};
/** Taken by every Kick Off publisher before any pool row, and by the one-live-copy trigger (migration 20261221150000). */
export const ZONE_PUBLISH_LOCK = 'zone_match:publish';
/**
 * A change of bank questions that Kick Off may have copies of. The copies change with their questions under the publish
 * lock, so it is taken here first, before any question, as every checker does; the other way round two of them can wait
 * for each other. Should that happen all the same, Postgres undoes one of the two whole, and here it is done again.
 * Whoever writes questions in a transaction of his own takes it as his first lock: `takePublishLock`.
 */
export const takePublishLock = (tx: typeof sql) => tx`SELECT pg_advisory_xact_lock(hashtext(${ZONE_PUBLISH_LOCK}))`;
export async function bankChange<T>(work: (tx: typeof sql) => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await sql.begin(async (t) => {
        const tx = t as unknown as typeof sql;
        await takePublishLock(tx);
        return work(tx);
      }) as T;
    } catch (error) {
      if (tries === 3 || (error as { code?: string }).code !== '40P01') throw error;
    }
  }
}

/** The pool id a bank question has in Kick Off (`zq-` + the start of its sha256), as SQL. */
export const kickOffPoolId = (questionId: ReturnType<typeof sql>) => sql`'zq-' || left(encode(sha256(convert_to(${questionId}::text, 'UTF8')), 'hex'), 16)`;
/** The pool id of the number question made from a bank question whose answer is a number (`zs-` of `bank:<id>`). */
export const kickOffStatPoolId = (questionId: ReturnType<typeof sql>) => sql`'zs-' || left(encode(sha256(convert_to('bank:' || ${questionId}::text, 'UTF8')), 'hex'), 16)`;

/**
 * Pure: whether a Kick Off question was made from a bank question. Those say nothing of where they come from, or "Question
 * bank" (number questions); one that was written for Kick Off or counted from match data names its source.
 */
export const isBankCopy = (itemId: string, payload: Record<string, unknown>): boolean =>
  /^z[qs]-/.test(itemId) && (String(payload.source ?? '').trim() || 'Question bank') === 'Question bank';

/**
 * Whether Kick Off has this bank question in its pool, live or waiting: as itself, as a number question made from it,
 * or as any question with the same words in any language (a written one, or another bank row), as heldElsewhere
 * compares the other way round. Shows and Weekend League reveal answers, so they never take one; Kick Off in turn never
 * takes one they used (heldElsewhere). `prompt` is the question's prompt (jsonb, one text per language). The wording
 * lookup uses the room_pool_zone_wordings index.
 */
export const inKickOffPool = (questionId: ReturnType<typeof sql>, prompt: ReturnType<typeof sql>) =>
  sql`(EXISTS (SELECT 1 FROM room_pool kp WHERE kp.game = 'zone_match' AND kp.item_id IN (${kickOffPoolId(questionId)}, ${kickOffStatPoolId(questionId)}))
    OR EXISTS (SELECT 1 FROM room_pool kp WHERE kp.game = 'zone_match'
                  AND zone_prompt_keys(kp.payload->'prompt') && zone_prompt_keys(${prompt})))`;

/**
 * Which of these Kick Off questions a show or a Weekend League holds now, the one test of every way into the pool (the
 * pool load, the daily check, HQ): its bank question by id (a show's `source_question_id`, a show's question list
 * `source_id`, the league's questions), as itself (zq-) or made into a number (zs-), or its wording in any language as a
 * show or a league question reads it (the stored pack, or the question as the league dealt it), compared as
 * zone_prompt_key compares (written out, so it works without that function too). Read under the shows' and the league's locks to be final.
 */
export async function heldElsewhere(db: typeof sql, items: ReadonlyArray<{ item_id: string; prompt: unknown }>): Promise<Set<string>> {
  if (items.length === 0) return new Set();
  const [{ drafts }] = await db<Array<{ drafts: boolean }>>`SELECT to_regclass('harness.show_packs') IS NOT NULL AS drafts`;
  const rows = await db<Array<{ item_id: string }>>`
    WITH packs AS (${drafts
      ? db`SELECT pack AS doc FROM wl_show_packs UNION ALL SELECT pack FROM harness.show_packs UNION ALL SELECT questions FROM harness.show_packs UNION ALL SELECT payload FROM wl_questions`
      : db`SELECT pack AS doc FROM wl_show_packs UNION ALL SELECT payload FROM wl_questions`}),
    ids AS (
      SELECT h.value #>> '{}' AS id FROM packs, jsonb_path_query(packs.doc, '$.**.source_question_id') AS h(value) WHERE jsonb_typeof(h.value) = 'string'
      UNION SELECT h.value #>> '{}' FROM packs, jsonb_path_query(packs.doc, '$.**.source_id') AS h(value) WHERE jsonb_typeof(h.value) = 'string'
      UNION SELECT source_question_id::text FROM wl_questions WHERE source_question_id IS NOT NULL
    ),
    pool_ids AS (SELECT 'zq-' || left(encode(sha256(convert_to(id, 'UTF8')), 'hex'), 16) AS item_id FROM ids
                 UNION SELECT 'zs-' || left(encode(sha256(convert_to('bank:' || id, 'UTF8')), 'hex'), 16) FROM ids),
    show_prompts AS (
      SELECT DISTINCT lower(btrim(regexp_replace(normalize(coalesce(h.value #>> '{}', ''), NFC), '[[:space:]]+', ' ', 'g'))) AS text
        FROM packs, jsonb_path_query(packs.doc, 'strict $.**.prompt.*') AS h(value) WHERE jsonb_typeof(h.value) = 'string'
    ),
    f AS (SELECT item_id, prompt::jsonb AS prompt FROM unnest(${db.array(items.map((i) => i.item_id))}::text[], ${db.array(items.map((i) => JSON.stringify(i.prompt ?? null)))}::text[]) AS f(item_id, prompt))
    SELECT f.item_id FROM f
     WHERE f.item_id IN (SELECT item_id FROM pool_ids)
        OR EXISTS (SELECT 1 FROM jsonb_each_text(CASE WHEN jsonb_typeof(f.prompt) = 'object' THEN f.prompt ELSE '{}'::jsonb END) AS p(locale, text)
                   JOIN show_prompts sp ON sp.text = lower(btrim(regexp_replace(normalize(coalesce(p.text, ''), NFC), '[[:space:]]+', ' ', 'g'))))`;
  return new Set(rows.map((r) => r.item_id));
}

/** The blind re-check's two checkers: loaded only as one run, both records of a question together (content-checks-load.ts). */
export const BLIND_RECHECKERS = ['astra-blind', 'opus-blind'] as const;

/** A number is checked only by a checker that worked it out without seeing ours (the first review saw it). */
const NUMBER_CHECKERS: ReadonlySet<string> = new Set(['claude-number', 'gemini-number', 'gpt-number']);
const BLIND_NUMBERS = new Set(['codex', 'claude', 'astra-blind', 'opus-blind', ...NUMBER_CHECKERS]);
/** The daily check's two checkers: written by the daily check alone, never imported (content-checks-load.ts). */
export const DAILY_CHECKERS: ReadonlySet<string> = new Set(['codex', 'claude']);

type Check = { checker: string; content_hash: string; verdict: string; review_run?: string | null; checked_at?: Date | string | null };
const isBlind = (c: Check) => (BLIND_RECHECKERS as readonly string[]).includes(c.checker);

/**
 * Pure: whether a question may load switched on. Its checks of the question as it reads now: a person kept it, or two
 * reviewers of different model families agree and nobody objects. Number questions count blind checks only. A question
 * the blind re-check took is the blind pair's alone: both of one run agree with us, or the daily pair did since; an
 * earlier reviewer cannot stand in for a blind checker that was not sure.
 */
export function loadable(checks: ReadonlyArray<Check>, hash: string, kind: 'mcq' | 'stat'): boolean {
  const now = checks.filter((c) => c.content_hash === hash);
  if (now.some((c) => c.verdict !== 'ok' && c.verdict !== 'unsure' && c.checker !== 'person')) return now.some((c) => c.checker === 'person' && c.verdict === 'ok');
  if (now.some((c) => c.checker === 'person' && c.verdict === 'ok')) return true;
  const families = (list: Check[]) => new Set(list.filter((c) => c.verdict === 'ok').map((c) => CHECKER_FAMILY[c.checker])).size;
  // The daily pair: both of one daily round (after `since`), both agreeing.
  const dailyPair = (since: number) => {
    const daily = now.filter((c) => DAILY_CHECKERS.has(c.checker) && c.review_run && c.checked_at && new Date(c.checked_at).getTime() > since);
    return daily.length === DAILY_CHECKERS.size && new Set(daily.map((c) => c.review_run)).size === 1 && families(daily) >= 2;
  };
  if (now.some(isBlind)) {
    const blind = now.filter(isBlind);
    const run = blind[0]!.review_run;
    if (run && blind.length === BLIND_RECHECKERS.length && blind.every((c) => c.review_run === run && c.verdict === 'ok')) return true;
    return dailyPair(Math.max(...blind.map((c) => (c.checked_at ? new Date(c.checked_at).getTime() : Infinity))));
  }
  // The daily check was not sure about this version (it turned it down): only its own pair of one round lets it in
  // after that, never one daily checker with an earlier reviewer.
  if (now.some((c) => DAILY_CHECKERS.has(c.checker) && c.verdict !== 'ok')) return dailyPair(-Infinity);
  // Daily records count only as a whole pair of one round, never one of them beside an earlier reviewer.
  // `gpt-pages` knew our answer: it is a second word, never the one that outvotes a checker who was not sure.
  const doubted = now.some((c) => c.verdict === 'unsure');
  const counted = now.filter((c) => !DAILY_CHECKERS.has(c.checker) && Object.hasOwn(CHECKER_FAMILY, c.checker) && (kind === 'mcq' ? !NUMBER_CHECKERS.has(c.checker) : BLIND_NUMBERS.has(c.checker)) && !(doubted && c.checker === 'gpt-pages'));
  return families(counted) >= 2 || dailyPair(-Infinity);
}

/** The daily check switches off at most this many questions a day. */
export const ZONE_OFF_PER_DAY = 10;

/**
 * Pure: whether a question that is live now, unchanged, stays live through a reload. A person's word decides. A
 * question the daily check has looked at is the daily check's: only it switches a live question off on objections, by
 * its own rule (both in one round) and its own daily limit, so a reload never does. Otherwise it is what let it in:
 * the blind pair, or the first review.
 */
export function keepsLive(checks: ReadonlyArray<Check>, hash: string, kind: 'mcq' | 'stat'): 'keep' | 'off' {
  const now = checks.filter((c) => c.content_hash === hash);
  const person = now.find((c) => c.checker === 'person');
  if (person) return person.verdict === 'ok' ? 'keep' : 'off';
  if (now.some((c) => DAILY_CHECKERS.has(c.checker))) return 'keep';
  return loadable(checks, hash, kind) ? 'keep' : 'off';
}

/** How the log says that a copy's text was corrected with its question. */
export const CORRECTED = 'Corrected with its question';
type Asks = { prompt?: unknown; options?: unknown; correctIndex?: unknown; value?: unknown };
const textsOf = (p: Asks): Array<Record<string, unknown>> => [p.prompt, ...(Array.isArray(p.options) ? p.options : [])].map((t) => (t && typeof t === 'object' ? t as Record<string, unknown> : {}));
const sameText = (a: unknown, b: unknown): boolean => String(a ?? '').trim().toLowerCase().replace(/\s+/g, ' ') === String(b ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
/** Pure: whether two versions of a question ask the same in English, with the same right answer. */
export function sameInEnglish(a: Asks, b: Asks): boolean {
  const [x, y] = [textsOf(a), textsOf(b)];
  return x.length === y.length && x.every((t, i) => sameText(t.en, y[i]!.en)) && (Array.isArray(a.options) ? a.correctIndex === b.correctIndex : Number(a.value) === Number(b.value));
}
/**
 * Pure: whether a question of a pool file is from before a correction, so that loading it would undo that. `copy`: as Kick
 * Off has it now. `bank`: its question as the bank has it, in the same shape. `corrected`: the copy got a text with its
 * question. The file is old when the copy asks what the bank asks and the file does not; and, once a correction came, when
 * it says anything that neither of the two says now. (Without one, better translations of a new file are welcome.)
 */
export function isOldText(file: Asks, copy: Asks, bank: Asks, corrected: boolean): boolean {
  if (sameInEnglish(copy, bank) && !sameInEnglish(file, bank)) return true;
  if (!corrected) return false;
  const [f, c, b] = [textsOf(file), textsOf(copy), textsOf(bank)];
  return f.some((t, i) => HASHED.some((l) => String(t[l] ?? '').trim() !== '' && String(t[l]).trim() !== String(c[i]?.[l] ?? '').trim() && String(t[l]).trim() !== String(b[i]?.[l] ?? '').trim()));
}

/** Two checkers, both of the question as it is now, both fine with it; or a person who looked and kept it (checker `person`). */
export const approved = (checks: ContentCheck[]) => checks.some((c) => c.checker === 'person') || (checks.length >= 2 && checks.every((c) => c.verdict === 'ok'));

export const contentChecks = {
  /** Every check of a question as it is now, per item: a check of older wording is left out. */
  async current(game: string, hashes: ReadonlyMap<string, string>, only?: readonly string[]): Promise<Map<string, ContentCheck[]>> {
    const rows = await sql<CheckRow[]>`
      SELECT item_id, checker, model, content_hash, verdict, how, note, source_url, checked_at, review_run FROM content_checks
      WHERE game = ${game} ${only ? sql`AND item_id = ANY(${[...only]}::text[])` : sql``} ORDER BY checker`;
    const out = new Map<string, ContentCheck[]>();
    for (const r of rows) {
      if (hashes.get(r.item_id) !== r.content_hash) continue;
      const list = out.get(r.item_id) ?? [];
      list.push({ checker: r.checker, model: r.model, verdict: r.verdict, how: r.how, note: r.note, url: r.source_url, at: r.checked_at.toISOString(), run: r.review_run });
      out.set(r.item_id, list);
    }
    return out;
  },
};

/** Hosts a checker's example or a placeholder names, never a real source. */
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PLACEHOLDER_HOSTS = /(^|\.)(example\.(com|org|net)|localhost|test|invalid)$/;
/**
 * Pure: a checker's page, as stored (600 characters), when it is a real web address: http(s), a host with a dot, not a
 * placeholder ("https://…", example.com); null otherwise. An approval "looked up" needs one.
 */
export function evidenceUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const url = raw.trim();
  // Too long to store whole: no link rather than a cut one that points elsewhere.
  if (url.length > 600) return null;
  // Written as the database keeps it (lowercase http(s)://), so what passes here is never refused there.
  if (/[\s…]/.test(url) || !/^https?:\/\//.test(url)) return null;
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    if (!/^[a-z0-9.-]+\.([a-z]{2,}|xn--[a-z0-9-]+)$/.test(host) || !host.split('.').every((l) => LABEL.test(l)) || PLACEHOLDER_HOSTS.test(host)) return null;
    return url;
  } catch {
    return null;
  }
}

/** Also as text for the database (`~*`), so that both tell a maker the same way. */
export const CLAUDE_MODEL = /claude|opus|sonnet|haiku|fable/;
/** Pure: the maker of a model, from its name; null when it cannot be told. */
export function modelFamily(model: string | null | undefined): string | null {
  const m = (model ?? '').toLowerCase();
  if (CLAUDE_MODEL.test(m)) return 'claude';
  if (/^gpt|codex|^o\d/.test(m)) return 'openai';
  if (/gemini/.test(m)) return 'gemini';
  return null;
}
