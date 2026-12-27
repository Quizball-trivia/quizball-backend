import { careerSpellings } from '../footballers/footballers.career.js';
import { recordsOfOneMan, withSharedNames } from '../footballers/footballers.same-man.js';
import { config } from '../../core/config.js';
import { withCareerNames } from './tenable.career.js';
import { sql, withStatementTimeout } from '../../db/index.js';
import { createDeadlineGuard, type OffTheClock } from '../../core/deadline-guard.js';
import { logger } from '../../core/logger.js';
import { installTeamNames } from '../name-reader/name-teams.js';
import { loadDirectoryIndex, footballerTypoVeto, loadTeamNames, withArabic, withGreek, withRussian, type Directory, type EntityKind, type TenableEntity } from './tenable.identify.js';
import { russianPinOf, russianRows, type RussianPin } from './tenable.russian.js';
import { greekPinOf, greekRows, type GreekPin } from './tenable.greek.js';
import { arabicPinOf, arabicRows, type ArabicPin } from './tenable.arabic.js';
import { aliasPinsOf, withAliases } from './tenable.aliases.js';
import { currentFootballerNames } from '../footballers/footballers.names.js';

const PAGE = 20_000;

/**
 * Players come from the word games' footballer release (one person keeps one id across games); managers, clubs and
 * nations from tenable_entities. Read in pages by id with plain statements (safe behind the transaction pooler).
 */
async function rows(kind: EntityKind, releaseId: string): Promise<TenableEntity[]> {
  const out: TenableEntity[] = [];
  let after = '';
  for (;;) {
    const page = kind === 'player'
      ? await sql<TenableEntity[]>`
          SELECT p.pid AS eid, p.name, p.game_name AS known, p.fame, p.aliases, m.qualifier
          FROM wordgame_players p LEFT JOIN tenable_player_meta m ON m.release_id = p.release_id AND m.pid = p.pid
          WHERE p.release_id = ${releaseId} AND p.pid > ${after} ORDER BY p.pid LIMIT ${PAGE}`
      : await sql<TenableEntity[]>`
          SELECT eid, name, known, fame, aliases, qualifier FROM tenable_entities
          WHERE release_id = ${releaseId} AND kind = ${kind} AND eid > ${after} ORDER BY eid LIMIT ${PAGE}`;
    out.push(...page);
    if (page.length < PAGE) return out;
    after = page[page.length - 1].eid;
  }
}

/** Directories nothing in use names (an old release looked up, a match that just ended): at most this many are kept. */
export const MAX_EXTRA = 4;
const held = new Map<string, Promise<Directory>>();
/** Loads that finished: what a caller holding a lock may use without waiting. */
const ready = new Map<string, Directory>();
/**
 * What served days, enabled room lists and live matches name: never evicted. Each game's keeper pins its own pairs
 * (Tenable, Darts 501); the union is kept.
 */
const pinnedBy = new Map<string, Set<string>>();
let pinned = new Set<string>();
/** Least recently used first, pinned ones skipped. */
function evict(): void {
  let extra = [...held.keys()].filter((key) => !pinned.has(key)).length;
  for (const key of held.keys()) {
    if (extra <= MAX_EXTRA) return;
    if (pinned.has(key)) continue;
    held.delete(key);
    ready.delete(key);
    extra -= 1;
  }
}
/** A failed load is answered with its error for this long before the database is asked again (an incident is not multiplied by traffic). */
export const FAILED_RETRY_MS = 5_000;
const failed = new Map<string, { until: number; error: unknown }>();
/**
 * A load whose database reads (every page of a release, its aliases, Russian and Greek names) have not answered by now
 * is given up: its error clears the cached promise like any failed load, so a pinned release is asked again instead of
 * every caller waiting on a query that stopped answering forever. Building the index is not counted: it takes 40 to
 * 70 s of a booting server, and took 113 s on an overloaded machine (2026-12-27), when a list that was nearly ready was
 * thrown away and loaded again in front of players.
 */
export const LOAD_DEADLINE_MS = 90_000;
// While a given-up load still runs (it holds a database admission slot), the release is refused at once, not loaded again.
const timedOut = (key: string) => new Error(`tenable_directory_load_timeout:${key}`);
const loads = createDeadlineGuard(timedOut);
/** How often a list to be loaded again looks whether the one given up before it has ended. */
const STUCK_LOOK_MS = 5_000;
/**
 * Whether each release this process has loaded had Russian names, kept for the life of the process (it outlives
 * eviction): a release evicted and loaded again keeps the first answer, so every day and match on this replica reads a
 * Cyrillic answer the same way until the next restart, even when a Russian pin is written in between.
 */
const russianPins = new Map<string, Promise<RussianPin | null>>();
/** The same for the Greek pins. */
const greekPins = new Map<string, Promise<GreekPin | null>>();
const arabicPins = new Map<string, Promise<ArabicPin | null>>();
/** The same for the alias pins (Portuguese spellings): read once per (kind, release) for the process lifetime. */
const aliasPins = new Map<string, Promise<string[]>>();

/**
 * A pin lookup, bounded server-side: plain statements behind the transaction pooler carry no statement timeout, and a
 * lookup that never settles would stay cached and keep every later load of the release waiting on it.
 */
const boundedLookup = <T>(read: (db: typeof sql) => Promise<T>): Promise<T> => withStatementTimeout((tx) => read(tx as unknown as typeof sql));

/** `offTheClock`: where the index is built, so that building does not count as waiting for the database. */
async function load(kind: EntityKind, releaseId: string, offTheClock: OffTheClock = (build) => build()): Promise<Directory> {
  const key = `${kind}:${releaseId}`;
  const started = Date.now();
  const own = await rows(kind, releaseId);
  if (own.length === 0) throw new Error(`tenable_release_empty:${key}`);
  let pins = aliasPins.get(key);
  if (!pins) {
    const asked = aliasPinsOf(sql, kind, releaseId);
    aliasPins.set(key, (pins = asked));
    asked.catch(() => { if (aliasPins.get(key) === asked) aliasPins.delete(key); });
  }
  // A footballer the release holds twice goes by the names of both records, in every script.
  const twice = kind === 'player' ? await recordsOfOneMan(key, () => loadAgain(kind, releaseId)) : [];
  const shared = (held: TenableEntity[]) => withSharedNames(held, twice, (row) => row.eid, (row) => [row.name, row.known]);
  const entities = shared(await withAliases(sql, kind, own, await pins));
  // Managers were footballers: another footballer's own name is not a misspelt manager.
  const typoVeto = kind === 'manager' ? () => footballerTypoVeto(currentFootballerNames()) : undefined;
  const fetched = Date.now();
  // Elapsed times include yields to gameplay and, for players, the Darts tail index.
  const buildTimes: Record<string, number> = {};
  async function timed<T>(label: string, build: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try { return await offTheClock(build); } finally { buildTimes[label] = Math.round(performance.now() - start); }
  }
  const latin = await timed('latin', () => loadDirectoryIndex(kind, releaseId, entities, 'latin', typoVeto));
  // The lookup itself is kept (two loads in flight share one answer); a failed one is not.
  let lookup = russianPins.get(key);
  if (!lookup) {
    const asked = boundedLookup((db) => russianPinOf(db, kind, releaseId));
    russianPins.set(key, (lookup = asked));
    asked.catch(() => { if (russianPins.get(key) === asked) russianPins.delete(key); });
  }
  const pin = await lookup;
  const russian = pin ? await russianRows(sql, kind, releaseId, entities, pin) : null;
  const cyrillic = russian ? await timed('cyrillic', () => loadDirectoryIndex(kind, releaseId, shared(russian), 'cyrillic', typoVeto)) : null;
  const base = cyrillic ? withRussian(latin, cyrillic) : latin;
  let greekLookup = greekPins.get(key);
  if (!greekLookup) {
    const asked = boundedLookup((db) => greekPinOf(db, kind, releaseId));
    greekPins.set(key, (greekLookup = asked));
    asked.catch(() => { if (greekPins.get(key) === asked) greekPins.delete(key); });
  }
  const greekPin = await greekLookup;
  const greek = greekPin ? await greekRows(sql, kind, releaseId, entities, greekPin) : null;
  const greekDirectory = greek ? await timed('greek', () => loadDirectoryIndex(kind, releaseId, shared(greek), 'greek', typoVeto)) : null;
  const withGr = greekDirectory ? withGreek(base, greekDirectory) : base;
  let arabicLookup = arabicPins.get(key);
  if (!arabicLookup) {
    const asked = boundedLookup((db) => arabicPinOf(db, kind, releaseId));
    arabicPins.set(key, (arabicLookup = asked));
    asked.catch(() => { if (arabicPins.get(key) === asked) arabicPins.delete(key); });
  }
  const arabicPin = await arabicLookup;
  const arabic = arabicPin ? await arabicRows(sql, kind, releaseId, entities, arabicPin) : null;
  const arabicDirectory = arabic ? await timed('arabic', () => loadDirectoryIndex(kind, releaseId, shared(arabic), 'arabic', typoVeto)) : null;
  let directory = arabicDirectory ? withArabic(withGr, arabicDirectory) : withGr;
  if (kind === 'player' && config.NODE_ENV === 'staging' && config.FOOTBALL_CAREER_PILOT === 'on') {
    const names = await boundedLookup(careerSpellings).catch(() => []);
    directory = withCareerNames(directory, names);
  }
  if (kind === 'club' || kind === 'nation') installTeamNames(kind, await timed('teams', () => loadTeamNames(directory)));
  const done = Date.now();
  logger.info({ kind, releaseId, entities: directory.size, russian: Boolean(russian), greek: Boolean(greek), ms: done - started, fetchMs: fetched - started, elapsedByAlphabetMs: buildTimes, buildMs: done - fetched }, 'Tenable directory loaded');
  return directory;
}

/**
 * The directory held stays in use until the new one is there. Never beside a load still running: a release is large.
 * Without a deadline here: who asks has one, and a load that ends after it still has to be put in.
 */
async function loadAgain(kind: EntityKind, releaseId: string): Promise<void> {
  const key = `${kind}:${releaseId}`;
  // One given up still runs, and puts its list there when it ends: that is the one to build anew.
  while (loads.stuck(key)) await new Promise<void>((resolve) => { setTimeout(resolve, STUCK_LOOK_MS).unref(); });
  const before = held.get(key);
  if (!before) return;
  await before;
  const directory = await load(kind, releaseId);
  // Dropped or asked for anew since: that one has the names already.
  if (held.get(key) !== before) return;
  held.set(key, Promise.resolve(directory));
  ready.set(key, directory);
}

export const tenableDirectories = {
  /**
   * The directory of exactly this (kind, release), loaded once per process; never "the newest". A failed load (or one
   * past LOAD_DEADLINE_MS) is remembered for FAILED_RETRY_MS only. An empty release is refused: a list judged against
   * nothing would mark every answer unknown. Russian or Greek names written for a release after this process loaded it are read after its next restart.
   */
  get(kind: EntityKind, releaseId: string): Promise<Directory> {
    const key = `${kind}:${releaseId}`;
    const cached = held.get(key);
    if (cached) {
      held.delete(key);
      held.set(key, cached);
      return cached;
    }
    const failure = failed.get(key);
    if (failure && failure.until > Date.now()) return Promise.reject(failure.error);
    // Not held either: the load still running puts its list there when it ends after all.
    if (loads.stuck(key)) return Promise.reject(timedOut(key));
    failed.delete(key);
    const loading = loads.run(key, LOAD_DEADLINE_MS, (offTheClock) => load(kind, releaseId, offTheClock), (directory) => {
      // Loaded or asked for again since: that one stays.
      if (held.has(key)) return;
      failed.delete(key);
      held.set(key, Promise.resolve(directory));
      ready.set(key, directory);
      evict();
    });
    held.set(key, loading);
    loading.then((directory) => { if (held.get(key) === loading) ready.set(key, directory); }, () => undefined);
    loading.catch((error: unknown) => {
      if (held.get(key) !== loading) return;
      held.delete(key);
      failed.set(key, { until: Date.now() + FAILED_RETRY_MS, error });
    });
    evict();
    return loading;
  },

  /** The (kind, release) pairs `source` uses now; pairs no source pins any more become ordinary extras. */
  pin(pairs: ReadonlyArray<{ kind: EntityKind; release: string }>, source = 'tenable'): void {
    pinnedBy.set(source, new Set(pairs.map((p) => `${p.kind}:${p.release}`)));
    pinned = new Set([...pinnedBy.values()].flatMap((keys) => [...keys]));
    evict();
  },

  /** Loads what served days and live matches pin, before they need it (boot, enable): gameplay never waits on a cold load. False when one could not be loaded. */
  async warm(pins: ReadonlyArray<{ kind: EntityKind; release: string }>): Promise<boolean> {
    const unique = [...new Map(pins.map((p) => [`${p.kind}:${p.release}`, p])).values()];
    const loaded = await Promise.all(unique.map((p) => tenableDirectories.get(p.kind, p.release).then(() => true, (error: unknown) => {
      logger.error({ err: error, ...p }, 'Tenable directory warm-up failed');
      return false;
    })));
    return !loaded.includes(false);
  },

  /** The directory when its load has finished in this process (never a load still running). */
  ready(kind: EntityKind, releaseId: string): Directory | undefined {
    return ready.get(`${kind}:${releaseId}`);
  },

  /** True when this (kind, release) is loaded in this process already. */
  loaded(kind: EntityKind, releaseId: string): boolean {
    return held.has(`${kind}:${releaseId}`);
  },

  /** Tests only. */
  clear(): void {
    held.clear();
    ready.clear();
    failed.clear();
    pinned = new Set();
    pinnedBy.clear();
    russianPins.clear();
    greekPins.clear();
  },
};
