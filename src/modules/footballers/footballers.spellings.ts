import { finishIndex, loadIndex } from '../../core/index-build.js';
import { sql } from '../../db/index.js';
import { compact, normalizeAnswer } from '../name-reader/name-text.js';
import { createVersionCache } from './footballers.overlay.js';

/**
 * Every way people write a footballer's name, in every language: spellings by ear, habitual misspellings, nicknames. One
 * list for every game, read by the shared reader (name-reader.ts) beside the names the content and the release have. It is
 * content: written by scripts/footballer-spellings-seed.ts, never in code. A man called just what a club is called is left
 * out of it: his nicknames would be the club's too.
 */
export interface Spellings {
  version: string;
  /** Whose spelling this text is, spaces and accents ignored. */
  of(text: string): readonly string[];
  by(pid: string): readonly string[];
  /** Whom this text means only in a question he answers ("Olo" of Olo Varnik); nobody anywhere else. */
  inPlace(text: string): readonly string[];
}

const NOBODY: readonly string[] = [];

type Rows = Iterable<{ pid: string; spellings: readonly string[]; in_place?: readonly string[] }>;
export const spellingsOf = (version: string, rows: Rows): Spellings => finishIndex(buildSpellings(version, rows));

type Keys = Map<string, string | string[]>;
function hold(keys: Keys, spelling: string, pid: string): void {
  const key = compact(normalizeAnswer(spelling));
  if (key.length < 2) return;
  const held = keys.get(key);
  if (held === undefined) keys.set(key, pid);
  else if (typeof held === 'string') { if (held !== pid) keys.set(key, [held, pid]); }
  else if (!held.includes(pid)) held.push(pid);
}
function whose(keys: Keys, text: string): readonly string[] {
  const held = keys.get(compact(normalizeAnswer(text)));
  return held === undefined ? NOBODY : typeof held === 'string' ? [held] : held;
}

function* buildSpellings(version: string, rows: Rows): Generator<void, Spellings> {
  const byPid = new Map<string, readonly string[]>();
  // Nearly every spelling is one man's, so a single id is kept without a list around it.
  const byKey: Keys = new Map();
  const placeKeys: Keys = new Map();
  for (const { pid, spellings, in_place: inPlace } of rows) {
    if (byPid.size % 100 === 99) yield;
    byPid.set(pid, spellings);
    for (const spelling of spellings) hold(byKey, spelling, pid);
    for (const spelling of inPlace ?? []) hold(placeKeys, spelling, pid);
  }
  return { version, of: (text) => whose(byKey, text), by: (pid) => byPid.get(pid) ?? NOBODY, inPlace: (text) => whose(placeKeys, text) };
}

const PAGE = 1_000;
let held: Spellings | null = null;

async function load(version: string): Promise<Spellings> {
  const [meta] = await sql<Array<{ players: number }>>`SELECT players FROM footballer_spelling_versions WHERE version = ${version}`;
  const rows: Array<{ pid: string; spellings: string[]; in_place: string[] }> = [];
  for (let after = ''; ;) {
    const page = await sql<Array<{ pid: string; spellings: string[]; in_place: string[] }>>`
      SELECT pid, spellings, in_place FROM footballer_spellings WHERE version = ${version} AND pid > ${after} ORDER BY pid LIMIT ${PAGE}`;
    rows.push(...page);
    if (page.length < PAGE) break;
    after = page[page.length - 1].pid;
  }
  if (rows.length !== meta?.players) throw new Error('footballer_spellings_incomplete');
  return loadIndex(buildSpellings(version, rows));
}
const cache = createVersionCache(load, 1);
let reads = 0;

/** The active list, read again only when another version is active; null when there is none (or no table yet). */
export async function activeSpellings(): Promise<Spellings | null> {
  const read = ++reads;
  try {
    const [active] = await sql<Array<{ version: string }>>`SELECT version FROM footballer_spelling_versions WHERE active LIMIT 1`;
    const list = active ? await cache.get(active.version) : null;
    // A slow older read never brings back a list that was switched off since.
    if (read === reads) held = list;
    return list;
  } catch (error) {
    if ((error as { code?: string }).code === '42P01') return null;
    throw error;
  }
}

/** The list as last read, for a refresh that could not read it. */
export const heldSpellings = (): Spellings | null => held;
