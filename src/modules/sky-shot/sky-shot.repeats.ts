import type { Sql } from 'postgres';
import { setImmediate as yieldToGames } from 'node:timers/promises';
import { finishIndex, loadIndex } from '../../core/index-build.js';
import { answerKey } from './sky-shot.match.js';

/**
 * The same question under another id. An id is used once, but two questions written side by side can ask the same: then
 * nearly every right answer of one is a right answer of the other. Lists of countries overlap by nature (who finished in
 * a World Cup's top four, who beat England), so a middling overlap counts only when the wording is mostly the same too.
 * Measured on the 247 questions of 31 December 2026 (30,628 pairs): the three real repeats came to 100/100, 97/97 and
 * 68/94 percent with wording 0.79, 0.46 and 0.58; the nearest different pair to 65/73 with wording 0.42.
 */
const SAME_ANSWERS = 0.85;
const SAME_LIST = 0.97;
const MANY_ANSWERS = 0.6;
const SAME_WORDING = 0.5;
/** Under this many answers a list says too little: then it has to be the same list, asked in mostly the same words. */
const FEWEST_ANSWERS = 5;

/** What is kept of a question to compare it: a number per spelling (the texts would take tens of megabytes), and its words. */
export interface Print { id: string; spellings: Uint32Array; ends: Uint32Array; words: ReadonlySet<string>; text: string; numbers: string }
interface Compared { question?: Record<string, unknown>; answers?: Array<{ name?: Record<string, unknown>; alt?: unknown }> }

const numberOf = (text: string): number => {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return h >>> 0;
};
const FILLER = new Set('name another other that has have had with from the for who was were are football footballer club team player men mens world cup any language whose its his their they this you one been named and'.split(' '));
const wordsOf = (text: string): Set<string> => new Set((text.toLowerCase().normalize('NFD').replace(/\p{M}+/gu, '').match(/[a-z0-9]{3,}/g) ?? []).filter((w) => !FILLER.has(w)).map((w) => w.slice(0, 6)));

function* printSteps(id: string, content: unknown): Generator<void, Print> {
  const c = (content ?? {}) as Compared;
  const spellings: number[] = []; const ends: number[] = [];
  for (const [i, a] of (Array.isArray(c.answers) ? c.answers : []).entries()) {
    if (i % 50 === 49) yield;
    const texts = [...Object.values(a.name ?? {}), ...(Array.isArray(a.alt) ? a.alt : [])].filter((t): t is string => typeof t === 'string');
    const keys = new Set(texts.map(answerKey).filter(Boolean).map(numberOf));
    if (keys.size === 0) continue;
    spellings.push(...keys); ends.push(spellings.length);
  }
  const en = typeof c.question?.['en'] === 'string' ? c.question['en'] : '';
  return { id, spellings: Uint32Array.from(spellings), ends: Uint32Array.from(ends), words: wordsOf(en), text: answerKey(en), numbers: [...new Set(en.match(/\d+/g) ?? [])].sort().join() };
}
export const printOf = (id: string, content: unknown): Print => finishIndex(printSteps(id, content));

/** Which answer a spelling is. One question is held against hundreds: the last one asked for is kept. */
let last: { of: Print; owner: Map<number, number> } | null = null;
function answerBySpelling(a: Print): Map<number, number> {
  if (last?.of === a) return last.owner;
  const owner = new Map<number, number>();
  for (let i = 0, k = 0; i < a.ends.length; i += 1) for (; k < a.ends[i]!; k += 1) owner.set(a.spellings[k]!, i);
  last = { of: a, owner };
  return owner;
}

/** Pure: of each question, the share of its answers the other one takes too. */
export function sharedAnswers(a: Print, b: Print): [number, number] {
  if (!a.ends.length || !b.ends.length) return [0, 0];
  const owner = answerBySpelling(a);
  const hit = new Uint8Array(a.ends.length);
  let inB = 0;
  for (let i = 0, k = 0; i < b.ends.length; i += 1) {
    let found = false;
    for (; k < b.ends[i]!; k += 1) { const o = owner.get(b.spellings[k]!); if (o !== undefined) { hit[o] = 1; found = true; } }
    if (found) inB += 1;
  }
  return [hit.reduce((n, x) => n + x, 0) / a.ends.length, inB / b.ends.length];
}

/** How much a word says, by how few of the questions use it. */
function weightsOf(prints: readonly Print[]): (word: string) => number {
  const uses = new Map<string, number>();
  for (const p of prints) for (const w of p.words) uses.set(w, (uses.get(w) ?? 0) + 1);
  return (w) => Math.log((prints.length + 1) / (uses.get(w) ?? 1));
}
function sameWording(a: Print, b: Print, weight: (word: string) => number): number {
  const sum = (words: Iterable<string>) => [...words].reduce((n, w) => n + weight(w) ** 2, 0);
  const long = Math.sqrt(sum(a.words) * sum(b.words));
  return long ? sum([...a.words].filter((w) => b.words.has(w))) / long : 0;
}

/** Pure: whether two questions are the same one for a player. */
export function asksTheSame(a: Print, b: Print, weight: (word: string) => number): boolean {
  if (a.text && a.text === b.text) return true;
  const both = Math.min(...sharedAnswers(a, b));
  // Two seasons of a league share most clubs: with other numbers in the question only the very same list counts.
  if (a.numbers && b.numbers && a.numbers !== b.numbers) return both >= SAME_LIST;
  if (Math.min(a.ends.length, b.ends.length) < FEWEST_ANSWERS) return both === 1 && sameWording(a, b, weight) >= SAME_WORDING;
  return both >= SAME_ANSWERS || (both >= MANY_ANSWERS && sameWording(a, b, weight) >= SAME_WORDING);
}

/** A question players were or will be asked, and where. */
export interface AskedOnce { print: Print; day: string | null; show: string | null }

const prints = new Map<string, Print>();
/** One question's print, made once for as long as it reads the same. `key`: its id with a hash of its content. */
export async function printFor(key: string, id: string, content: () => Promise<unknown> | unknown): Promise<Print> {
  const known = prints.get(key);
  if (known) return known;
  const made = await loadIndex(printSteps(id, await content()));
  prints.set(key, made);
  return made;
}

let shows = new Map<string, Print[]>();
interface ShowPackRow { rounds?: Array<{ questions?: Array<{ prompt?: { en?: string }; sky?: { library_id?: string; answers?: Array<{ n?: Record<string, string>; a?: string[] }> } }> }> }

/**
 * Everything the stored days and the shows ask, as they asked it: a question changed in the library since is still what
 * players had. Only what is new or changed is read whole, a day at a time; the rest is known by its hash. The first time
 * on a server it reads them all: call it once before taking a lock.
 */
export async function askedBefore(sql: Sql): Promise<AskedOnce[]> {
  const rows = await sql<Array<{ id: string; hash: string; day: string }>>`
    SELECT p->>'id' AS id, md5(p::text) AS hash, day::text AS day FROM sky_shot_days, jsonb_array_elements(prompts->'prompts') AS p ORDER BY day`;
  const keyOf = (r: { id: string; hash: string }) => `day:${r.id}:${r.hash}`;
  for (const day of new Set(rows.filter((r) => !prints.has(keyOf(r))).map((r) => r.day))) {
    // Its hash comes with it: a question changed since the first read is kept as what it is now.
    const stored = await sql<Array<{ id: string; hash: string; p: unknown }>>`SELECT p->>'id' AS id, md5(p::text) AS hash, p FROM sky_shot_days, jsonb_array_elements(prompts->'prompts') AS p WHERE day = ${day}::date`;
    for (const r of stored) await printFor(keyOf(r), r.id, () => r.p);
  }
  // One stored or changed between the two reads is not there yet: it is read the next time.
  const asked: AskedOnce[] = rows.flatMap((r) => { const print = prints.get(keyOf(r)); return print ? [{ print, day: r.day, show: null }] : []; });
  const [{ there }] = await sql<Array<{ there: boolean }>>`SELECT to_regclass('public.wl_show_packs') IS NOT NULL AS there`;
  const packs = there ? await sql<Array<{ slug: string; date: string; hash: string }>>`SELECT slug, event_date::text AS date, md5(pack::text) AS hash FROM wl_show_packs` : [];
  const now = new Map<string, Print[]>();
  for (const { slug, date, hash } of packs) {
    const key = `${slug}:${date}:${hash}`;
    let made = shows.get(key);
    if (!made) {
      made = [];
      const [row] = await sql<Array<{ pack: ShowPackRow }>>`SELECT pack FROM wl_show_packs WHERE slug = ${slug} AND event_date = ${date}::date`;
      for (const [i, q] of (row?.pack.rounds ?? []).flatMap((r) => r.questions ?? []).entries()) {
        // Only typed questions have lists that can be compared.
        if (!q.sky?.answers) continue;
        made.push(await loadIndex(printSteps(q.sky.library_id ?? `show:${date}:${i}`, { question: q.prompt, answers: q.sky.answers.map((a) => ({ name: a.n, alt: a.a })) })));
      }
    }
    now.set(key, made);
    asked.push(...made.map((print) => ({ print, day: null, show: date })));
  }
  shows = now;
  const used = new Set(rows.map(keyOf));
  if (prints.size > used.size + 200) for (const key of prints.keys()) if (!used.has(key)) prints.delete(key);
  return asked;
}

/** Ready questions no day holds that ask something new: no day, no show and no other one of them asks it. */
export async function newQuestions(sql: Sql, asked: readonly AskedOnce[]): Promise<number> {
  const rows = await sql<Array<{ id: string; hash: string; content: unknown }>>`
    SELECT q.id, md5(q.content::text) AS hash, q.content FROM sky_shot_questions q
     WHERE q.status = 'ready' AND NOT EXISTS (SELECT 1 FROM sky_shot_days d, jsonb_array_elements(d.prompts->'prompts') AS p WHERE p->>'id' = q.id) ORDER BY q.seq LIMIT 100`;
  const candidates = [];
  for (const r of rows) candidates.push(await printFor(`${r.id}:${r.hash}`, r.id, () => r.content));
  return candidates.length - (await repeatsAmong(candidates, asked)).size;
}

/** Of these questions, in their order, those that ask what was asked before or what an earlier one of them asks: with whom each shares it. */
export async function repeatsAmong(candidates: readonly Print[], asked: readonly AskedOnce[]): Promise<Map<string, AskedOnce>> {
  const weight = weightsOf([...asked.map((a) => a.print), ...candidates]);
  const found = new Map<string, AskedOnce>();
  const kept: AskedOnce[] = [];
  let since = performance.now();
  for (const print of candidates) {
    let twin: AskedOnce | undefined;
    for (const a of [...asked, ...kept]) {
      if (performance.now() - since >= 15) { await yieldToGames(); since = performance.now(); }
      // Its own id: a day never takes one a day holds, but one a show asked it could.
      if (a.print.id === print.id || asksTheSame(print, a.print, weight)) { twin = a; break; }
    }
    if (twin) found.set(print.id, twin); else kept.push({ print, day: null, show: null });
  }
  return found;
}
