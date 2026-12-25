import { sql } from '../../db/index.js';
import { compact, normalizeAnswer } from '../name-reader/name-text.js';

/**
 * Every way people write a footballer's name, in every language: spellings by ear, habitual misspellings, nicknames. One
 * list for every game, read by the shared reader (name-reader.ts) beside the names the content and the release have. It is
 * content: written by scripts/footballer-spellings-seed.ts, never in code.
 */
export interface Spellings {
  version: string;
  /** Whose spelling this text is, spaces and accents ignored. */
  of(text: string): readonly string[];
  by(pid: string): readonly string[];
}

const NOBODY: readonly string[] = [];

export function spellingsOf(version: string, rows: Iterable<{ pid: string; spellings: readonly string[] }>): Spellings {
  const byPid = new Map<string, readonly string[]>();
  // Nearly every spelling is one man's, so a single id is kept without a list around it.
  const byKey = new Map<string, string | string[]>();
  for (const { pid, spellings } of rows) {
    byPid.set(pid, spellings);
    for (const spelling of spellings) {
      const key = compact(normalizeAnswer(spelling));
      if (key.length < 2) continue;
      const held = byKey.get(key);
      if (held === undefined) byKey.set(key, pid);
      else if (typeof held === 'string') { if (held !== pid) byKey.set(key, [held, pid]); }
      else if (!held.includes(pid)) held.push(pid);
    }
  }
  return {
    version,
    of: (text) => { const held = byKey.get(compact(normalizeAnswer(text))); return held === undefined ? NOBODY : typeof held === 'string' ? [held] : held; },
    by: (pid) => byPid.get(pid) ?? NOBODY,
  };
}

const PAGE = 1_000;
let held: Spellings | null = null;

async function load(version: string, players: number): Promise<Spellings> {
  const rows: Array<{ pid: string; spellings: string[] }> = [];
  for (let after = ''; ;) {
    const page = await sql<Array<{ pid: string; spellings: string[] }>>`
      SELECT pid, spellings FROM footballer_spellings WHERE version = ${version} AND pid > ${after} ORDER BY pid LIMIT ${PAGE}`;
    rows.push(...page);
    if (page.length < PAGE) break;
    after = page[page.length - 1].pid;
  }
  if (rows.length !== players) throw new Error('footballer_spellings_incomplete');
  return spellingsOf(version, rows);
}

/** The active list, read again only when another version is active; null when there is none (or no table yet). */
export async function activeSpellings(): Promise<Spellings | null> {
  try {
    const [active] = await sql<Array<{ version: string; players: number }>>`SELECT version, players FROM footballer_spelling_versions WHERE active LIMIT 1`;
    if (!active) held = null;
    else if (held?.version !== active.version) held = await load(active.version, active.players);
    return held;
  } catch (error) {
    if ((error as { code?: string }).code === '42P01') return null;
    throw error;
  }
}

/** The list as last read, for a refresh that could not read it. */
export const heldSpellings = (): Spellings | null => held;
