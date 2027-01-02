import type { sql } from '../../db/index.js';
import { listInUse, playersList } from './harness.lists.js';
import { NO_PLACE, type Leans, type Unfit } from './harness.wishes.days.js';

// What HQ knows about footballers when it makes a day by itself: the checked Tic Tac Toe answer set that is in use
// (who played where, for which country, what they won), how famous they are (the footballer release the word games
// play on), and the clues a career rules out. Read once per round and only when a day is missing.
//
// Two rules every maker follows:
//   - "yes" is only what the answer set lists;
//   - not listed is not "no": only a ruled-out clue is a "no".

type Db = typeof sql;

export interface MadeDay {
  day: string; number: number; contentVersion: number; content: object;
  /** Other columns of the row, by name (answers kept apart from the public board). */
  apart?: Record<string, object>;
  /** The country the day was made for (markets.code), and whether nothing about it was left. */
  lean?: string;
  plain?: true;
  /** Why it is below its maker's own bar: nothing better was found, and it is stored all the same (harness.days.weak.ts). */
  weak?: string;
}

/** One puzzle of a day. `key`: what identifies it when a later day is made; one line for each part that can be wrong by itself. */
export interface JudgedItem { key: string; text: string }

/** A day that was turned down for some of its puzzles: the others (`keys`) stay in it when it is made again. */
export interface KeptDay { row: MadeDay; keys: ReadonlySet<string> }
export type Kept = ReadonlyMap<string, KeptDay>;

/** `wrong`: what the facts say against a day, in words. `unseen`: puzzles with a part they say nothing sure about: no mistake was found there, and none was ruled out. */
export interface Held { factKeys?: ReadonlyMap<string, string>; wrong: ReadonlyMap<string, readonly string[]>; unseen: number; /** Days another machine has to look at, and has not. */ unread?: number }

/** A daily game whose days are made from the checked facts (harness.days.drawn.ts stores them). */
export interface DayMaker {
  /** The game, when countries can have days of it (daily_country_days): what they show is not to be shown again either. */
  countries?: string;
  label: string;
  table: string;
  /** The column that holds the day. */
  column: string;
  ahead: number;
  calendar: { LAST_DAY: string };
  /** The day players are on, when it does not turn with the other daily games. */
  today?(now: Date): string;
  /** The first day of a game that is made before it opens. */
  starts?: string;
  /** The lock the game's own seed scripts take, so a hand seed and HQ never interleave. */
  lock: string;
  /** The missing days, nearest first, made today; fewer than asked when what is good enough runs out. `avoid`: puzzles that were turned down, by key. `leans`: days the team asked to be about one country. */
  rows(tx: Db, days: readonly string[], today: string, seedOf?: () => number, avoid?: ReadonlySet<string>, kept?: Kept, leans?: Leans): Promise<MadeDay[]>;
  /** Each day puzzle by puzzle, as the Day Judge reads it (harness.days.judge.ts). */
  items(tx: Db, rows: ReadonlyArray<Pick<MadeDay, 'day' | 'content' | 'apart'>>): Promise<JudgedItem[][]>;
  /** Where the friend and online rooms of the game get theirs: a day never asks what a room asks. */
  rooms: { table: 'room_pool' | 'duel_pool'; game: string };
  /** The column its answers are kept in, when that is not `column`. */
  apart?: string;
  /** Faults of one dealing, which say nothing against the puzzle itself: it may come back with other footballers. */
  dealt?: readonly string[];
  /** Of the days about to be stored, those that may not be any more: what they were made of was corrected or taken out since. Read under the game's lock. */
  spoilt?(tx: Db, rows: readonly MadeDay[]): Promise<ReadonlySet<string>>;
  /** What is put in order before the missing days are counted, under the game's lock. */
  before?(tx: Db): Promise<void>;
  /** These stored days held against the facts of today. Reads only. */
  wrongNow?(tx: Db, rows: ReadonlyArray<Pick<MadeDay, 'day' | 'content' | 'apart'> & { version?: string }>, today: string, now?: Date): Promise<Held>;
  /** What else the game writes when a day is stored, in the same transaction. */
  stored?(tx: Db, row: MadeDay): Promise<void>;
  /** Whether what the game plays on a stored day is not what the day says any more: somebody changed one of the two by hand. */
  strays?(tx: Db, day: string): Promise<boolean>;
  /** Two days nobody has played yet changed places: what the game keeps by day follows. */
  moved?(tx: Db, from: string, to: string): Promise<void>;
  /** How badly two stored days would sit beside their new neighbours if they changed places. */
  unfit?(tx: Db, today: string): Promise<Unfit>;
}

/** Making days takes real work: a round makes at most this many, and the next round the rest. */
export const DAYS_PER_ROUND = 10;

export const LANGS = ['en', 'es', 'ka', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'] as const;
export type Lang = (typeof LANGS)[number];
export type Text12 = Record<Lang, string>;

/** The text in all twelve languages, or null when one is missing: a day is never stored with a language to fill in later. */
export function text12(value: unknown): Text12 | null {
  if (!value || typeof value !== 'object') return null;
  const out = {} as Text12;
  for (const lang of LANGS) {
    const text = (value as Record<string, unknown>)[lang];
    if (typeof text !== 'string' || text.trim() === '') return null;
    out[lang] = text.trim();
  }
  return out;
}

const WHOLE_LETTERS: Record<string, string> = { ø: 'o', ł: 'l', đ: 'd', ð: 'd', ß: 'ss', æ: 'ae', œ: 'oe', ı: 'i', þ: 'th' };
/** A name without accents, case and punctuation, to tell whether two are the same. */
export const foldText = (s: string): string => s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[øłđðßæœıþ]/g, (ch) => WHOLE_LETTERS[ch]!).replace(/[^a-z0-9]+/g, ' ').trim();

/** A small seeded random source (mulberry32): the same seed makes the same day. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const daysApart = (a: string, b: string): number => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
/** The server answers whoever is waiting. */
const breathe = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
/** Long work asks this often and lets the server breathe whenever it has worked for a moment: games run on the same process. */
export function pacer(ms = 10): () => Promise<void> {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < ms) return;
    await breathe();
    since = performance.now();
  };
}

export interface Footballer {
  /** His id in the answer set. */
  id: string;
  /** His id in the footballer release (what a typed name is read as): the same, `wd:` and his Wikidata id, or another record of his. */
  pid: string;
  name: string;
  fame: number;
}

/** `how`: what the clue asks for; one trophy can be asked in two ways (played in the campaign, or in the squad). */
export interface Clue { ref: string; family: string; how: string; label: Text12 | null; players: Set<string> }

/** How many footballers every two lists share (`i|j`, i before j), counted footballer by footballer. */
export function together(lists: ReadonlyArray<ReadonlySet<string>>): Map<string, number> {
  const inLists = new Map<string, number[]>();
  lists.forEach((players, i) => { for (const p of players) (inLists.get(p) ?? inLists.set(p, []).get(p)!).push(i); });
  const both = new Map<string, number>();
  for (const at of inLists.values()) for (let x = 0; x < at.length; x += 1) for (let y = x + 1; y < at.length; y += 1) both.set(`${at[x]}|${at[y]}`, (both.get(`${at[x]}|${at[y]}`) ?? 0) + 1);
  return both;
}

/** Two lists this alike are one club under two names. */
const SAME_CLUB = 0.85;
/** Too few known footballers to tell whether two lists are the same club. */
export const MIN_CLUB_PLAYERS = 12;

/** Pure: the answer set can hold a club twice under two names. Its lists, put together club by club. */
export function mergeClubs(lists: readonly Clue[]): Clue[][] {
  const usable = lists.filter((c) => c.players.size >= MIN_CLUB_PLAYERS);
  const group = usable.map((_, i) => i);
  const root = (i: number): number => (group[i] === i ? i : (group[i] = root(group[i]!)));
  for (const [key, both] of together(usable.map((c) => c.players))) {
    const [i, j] = key.split('|').map(Number) as [number, number];
    if (both / Math.min(usable[i]!.players.size, usable[j]!.players.size) >= SAME_CLUB) group[root(i)] = root(j);
  }
  const merged = new Map<number, Clue[]>();
  usable.forEach((c, i) => merged.set(root(i), [...(merged.get(root(i)) ?? []), c]));
  return [...merged.values()];
}

/** How well known a club is: the mean fame of its fifteen best known footballers. */
export const standing = (players: Iterable<string>, fame: ReadonlyMap<string, number>): number =>
  [...players].map((p) => fame.get(p) ?? 0).sort((x, y) => y - x).slice(0, 15).reduce((s, f) => s + f, 0) / 15;

/** The answer set in use. */
export async function answerSet(tx: Db): Promise<string> {
  const [row] = await tx<Array<{ id: string }>>`SELECT id FROM football_grid_judge_versions WHERE status = 'active'`;
  if (!row) throw new Error('No checked answer set is in use, so there are no facts to make a day from');
  return row.id;
}

/** The newest finished footballer release: how famous everyone is today. */
export async function newestRelease(tx: Db): Promise<string> {
  const id = await playersList(tx, await listInUse(tx));
  if (!id) throw new Error('No footballer release with all its names is here, so nobody knows who is famous');
  return id;
}

/**
 * Everything a day is held against, by the names of its releases: the same words twice mean that nothing was corrected in
 * between. `held`: the answer set stays the one in use until the transaction ends.
 */
export async function factsInUse(tx: Db, list: string | null, held = false): Promise<string> {
  const [set] = await tx<Array<{ id: string }>>`SELECT id FROM football_grid_judge_versions WHERE status = 'active' ${held ? tx`FOR SHARE` : tx``}`;
  const [careers] = await tx<Array<{ all: string }>>`
    SELECT concat_ws(' ', (SELECT string_agg(DISTINCT release, ',' ORDER BY release) FROM football_grid_ruled_out),
                          (SELECT string_agg(DISTINCT release, ',' ORDER BY release) FROM football_career_snapshot WHERE judge_version_id = ${set?.id ?? null}),
                          (SELECT count(*) || ' ' || max(observed_at) FROM football_grid_sheets)) AS all`;
  return [set?.id, await playersList(tx, list), careers!.all].join(' ');
}

/** From this fame up, a footballer whose release record holds no fact is looked for under his other record. */
const OTHER_RECORD_FAME = 20;

/** The well-known footballers of a release, best known first, each with the id the answer set knows him by. */
export async function footballers(tx: Db, version: string, release: string, minFame: number): Promise<Footballer[]> {
  const rows = await tx<Array<{ pid: string; own: string; name: string; fame: number }>>`
    SELECT w.pid, coalesce(p.id::text, w.pid) AS own, w.name, w.fame
      FROM wordgame_players w LEFT JOIN football_players p ON p.wikidata_id = substr(w.pid, 4) AND w.pid LIKE 'wd:%'
     WHERE w.release_id = ${release} AND w.fame >= ${minFame} AND (p.id IS NOT NULL OR w.pid ~ '^[0-9a-f]{8}-[0-9a-f-]{27}$')`;
  if (rows.length === 0) throw new Error(`The footballer release ${release} is not here`);
  const listed = new Set((await tx<Array<{ id: string }>>`
    SELECT football_player_id::text AS id FROM football_grid_judge_players
     WHERE judge_version_id = ${version} AND football_player_id = ANY(${tx.array(rows.map((r) => r.own))}::uuid[])`).map((r) => r.id));
  const folded = new Map((await tx<Array<{ stub: string; id: string }>>`
    SELECT stub_player_id::text AS stub, canonical_player_id::text AS id FROM football_grid_judge_player_identities WHERE judge_version_id = ${version}`).map((r) => [r.stub, r.id]));
  // A star the release holds under one record and the answer set under another: the same name, held by nobody else, and
  // not born on another day.
  const lost = rows.filter((r) => r.fame >= OTHER_RECORD_FAME && !listed.has(r.own) && !folded.has(r.own));
  const others = new Map<string, Array<{ id: string; born: string | null }>>();
  const bornOn = new Map<string, string | null>();
  if (lost.length > 0) {
    for (const r of await tx<Array<{ id: string; born: string | null }>>`
      SELECT id::text AS id, date_of_birth::text AS born FROM football_players WHERE id = ANY(${tx.array(lost.map((r) => r.own))}::uuid[])`) bornOn.set(r.id, r.born);
    const names = [...new Set(lost.flatMap((r) => [r.name, r.name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '')]))];
    for (const r of await tx<Array<{ id: string; name: string; born: string | null }>>`
      SELECT jp.football_player_id::text AS id, jp.name_en AS name, f.date_of_birth::text AS born
        FROM football_grid_judge_players jp LEFT JOIN football_players f ON f.id = jp.football_player_id
       WHERE jp.judge_version_id = ${version} AND jp.name_en = ANY(${tx.array(names)}::text[])
         AND NOT EXISTS (SELECT 1 FROM wordgame_players w WHERE w.release_id = ${release} AND w.pid = jp.football_player_id::text)`) {
      others.set(foldText(r.name), [...(others.get(foldText(r.name)) ?? []), r]);
    }
  }
  const taken = new Set<string>();
  const out: Footballer[] = [];
  for (const r of [...rows].sort((a, b) => b.fame - a.fame || (a.pid < b.pid ? -1 : 1))) {
    const same = others.get(foldText(r.name)) ?? [];
    const born = bornOn.get(r.own);
    const his = same.length === 1 && !(born && same[0]!.born && born !== same[0]!.born);
    const id = listed.has(r.own) ? r.own : folded.get(r.own) ?? (r.fame >= OTHER_RECORD_FAME && his ? same[0]!.id : null);
    if (id === null || taken.has(id)) continue;
    taken.add(id);
    out.push({ id, pid: r.pid, name: r.name, fame: r.fame });
  }
  return out;
}

/** An id the answer set and the career pages can know; days loaded by hand hold others too. */
export const isPlayerId = (id: string): boolean => /^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(id);

/** What the answer set lists for these footballers in the given families of clues, with each clue's text. */
export async function clues(tx: Db, version: string, families: readonly string[], among: readonly Footballer[]): Promise<Clue[]> {
  const rows = await tx<Array<{ ref: string; family: string; how: string; players: string[] }>>`
    WITH among AS MATERIALIZED (SELECT unnest(${tx.array(among.map((p) => p.id))}::uuid[]) AS id)
    SELECT d.entity_ref AS ref, d.family, d.predicate AS how, array_agg(cp.football_player_id::text) AS players
      FROM football_grid_criterion_definitions d
      JOIN football_grid_criterion_players cp ON cp.definition_id = d.id AND cp.judge_version_id = ${version}
      JOIN among ON among.id = cp.football_player_id
     WHERE d.family = ANY(${tx.array([...families])}::text[])
     GROUP BY d.entity_ref, d.family, d.predicate`;
  // The newest published wording of each clue.
  const labels = await tx<Array<{ ref: string; label: Record<string, string | null> }>>`
    SELECT DISTINCT ON (d.entity_ref) d.entity_ref AS ref,
           jsonb_build_object('en', c.label_en, 'es', c.label_es, 'ka', c.label_ka, 'tr', c.label_tr, 'ru', c.label_ru, 'pt', c.label_pt,
                              'de', c.label_de, 'fr', c.label_fr, 'el', c.label_el, 'it', c.label_it, 'id', c.label_id, 'ar', c.label_ar) AS label
      FROM football_grid_criterion_bindings b
      JOIN football_grid_criterion_definitions d ON d.id = b.definition_id AND d.family = ANY(${tx.array([...families])}::text[])
      JOIN football_grid_criteria c ON c.id = b.criterion_id
      JOIN football_grid_content_releases r ON r.id = c.release_id AND r.status = 'published'
     WHERE b.judge_version_id = ${version} AND b.status = 'bound'
     ORDER BY d.entity_ref, c.created_at DESC, c.id`;
  const textOf = new Map(labels.map((l) => [l.ref, text12(l.label)]));
  return rows.map((r) => ({ ref: r.ref, family: r.family, how: r.how, label: textOf.get(r.ref) ?? null, players: new Set(r.players) }));
}

/** Of these links (a footballer and a clue), those his career rules out, as `id|ref`. A clue nobody ruled out proves nothing. */
export async function ruledOutLinks(tx: Db, links: ReadonlyArray<{ id: string; ref: string }>): Promise<Set<string>> {
  const known = links.filter((l) => /^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(l.id));
  if (known.length === 0) return new Set();
  const rows = await tx<Array<{ id: string; ref: string }>>`
    SELECT l.id::text AS id, l.ref FROM unnest(${tx.array(known.map((l) => l.id))}::uuid[], ${tx.array(known.map((l) => l.ref))}::text[]) AS l(id, ref)
      JOIN football_grid_ruled_out_clues c ON c.clue_key = l.ref
      JOIN football_grid_ruled_out r ON r.player_id = l.id AND r.expires_at > now()
     WHERE c.bit < length(r.clues) AND get_bit(r.clues, c.bit) = 1`;
  return new Set(rows.map((r) => `${r.id}|${r.ref}`));
}

/** What a stored day shows, and how long that rests. `never`: nearer than this is against the game's own rule. `rest`: the longer rest a day gets when it can. */
export interface Resting { day: string; key: string; never: number; rest: number }
/** Pure: how badly two stored days would sit if they changed places, or one of them where none is, by what the days around them show. */
export function restClash(shown: readonly Resting[]): Unfit {
  const by = new Map<string, Resting[]>();
  const of = new Map<string, Resting[]>();
  for (const s of shown) {
    by.set(s.key, [...(by.get(s.key) ?? []), s]);
    of.set(s.day, [...(of.get(s.day) ?? []), s]);
  }
  return (from, to) => {
    const at = (day: string) => (day === from ? to : day === to ? from : day);
    let [breaks, worse] = [0, 0];
    for (const s of [...(of.get(from) ?? []), ...(of.get(to) ?? [])]) for (const near of by.get(s.key)!) {
      const gap = Math.abs(daysApart(at(near.day), at(s.day)));
      if (gap === 0) continue;
      if (gap < s.never) breaks += 1;
      else worse += Math.max(0, s.rest - gap);
    }
    return breaks * NO_PLACE + Math.min(worse, NO_PLACE - 1);
  };
}
