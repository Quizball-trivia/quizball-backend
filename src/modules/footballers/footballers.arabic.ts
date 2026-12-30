import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { createActiveVersion, createVersionCache, overlayView, roomOverlayView } from './footballers.overlay.js';
import { recordsOfOneMan, sharedNames } from './footballers.same-man.js';
import { loadPlayerIndex, type ScopableIndex, type Universe, type UniversePlayer } from './footballers.universe.js';

/**
 * Arabic names for the word games, as a versioned overlay shared by every release (wordgame_ar_versions /
 * wordgame_ar_names), exactly like the Russian one (footballers.russian.ts) but with Arabic alternative spellings, which
 * are read as aliases. A run or room freezes the version it started with and is judged with exactly that one.
 */

const PAGE = 2_000;
const ACTIVE_TTL_MS = 60_000;
/** Versions held per process; an older one is loaded again when a run that froze it moves. */
const MAX_HELD = 2;

async function loadRows(version: string): Promise<UniversePlayer[]> {
  const rows: UniversePlayer[] = [];
  let after = '';
  for (;;) {
    const page = await sql<Array<{ pid: string; name_ar: string; game_name_ar: string; aliases_ar: string[]; fame: number }>>`
      SELECT pid, name_ar, game_name_ar, aliases_ar, fame FROM wordgame_ar_names
      WHERE version = ${version} AND pid > ${after} ORDER BY pid LIMIT ${PAGE}
    `;
    for (const row of page) rows.push({ pid: row.pid, name: row.name_ar, game: row.game_name_ar, fame: row.fame, aliases: row.aliases_ar ?? [] });
    if (page.length < PAGE) return rows;
    after = page[page.length - 1].pid;
  }
}

async function load(version: string): Promise<ScopableIndex> {
  const started = Date.now();
  const [meta] = await sql<Array<{ players: number }>>`SELECT players FROM wordgame_ar_versions WHERE version = ${version}`;
  if (!meta) throw new Error('wordgame_ar_version_missing');
  const rows = await loadRows(version);
  if (rows.length !== meta.players) throw new Error('wordgame_ar_version_incomplete');
  const index = await loadPlayerIndex(version, sharedNames(rows, await recordsOfOneMan(`Arabic names ${version}`, () => cache.loadAgain(version))), 'arabic');
  logger.info({ version, players: rows.length, ms: Date.now() - started }, 'Word game Arabic names loaded');
  return index;
}

const cache = createVersionCache(load, MAX_HELD);
const active = createActiveVersion(async () => {
  const [row] = await sql<Array<{ version: string }>>`SELECT version FROM wordgame_ar_versions WHERE active LIMIT 1`;
  return row?.version ?? null;
}, ACTIVE_TTL_MS);

/** The version if this process already holds it: lets a caller under a transaction avoid a database read. */
export const heldArabicIndex = (version: string): ScopableIndex | undefined => cache.held(version);
/** The same without counting it as a use. */
export const peekArabicIndex = (version: string): ScopableIndex | undefined => cache.peek(version);

/** One version, loaded once per process (a failed load is not remembered); concurrent callers share the load. */
export const arabicIndex = (version: string): Promise<ScopableIndex> => cache.get(version);

/** The version new runs and rooms freeze; null while Arabic names are not switched on. */
export const activeArabicVersion = (now = Date.now()): Promise<string | null> => active.get(now);

/** The active version as last read, without reading: for callers under a transaction (they warmed it before). */
export const knownActiveArabicVersion = (): string | null => active.known();

/**
 * A room's Arabic names for its hydrator: the view it already holds, else the version from memory, else (only before
 * the match lock) a load. Under the lock a version not in memory is a retryable refusal, never a database read.
 */
export const roomArabicView = (universe: Universe, held: Universe | null | undefined, version: string, underLock: boolean): Promise<Universe> =>
  roomOverlayView(universe, held, version, underLock, cache);

/** The release's footballers under their Arabic names (only those the release has). */
export const arabicView = (universe: Universe, index: ScopableIndex): Universe => overlayView(universe, index);

/** Tests only. */
export function forgetArabic(): void {
  cache.forget();
  active.forget();
}
