import { config } from '../../core/config.js';
import { careerSpellings, withCareerVeto } from './footballers.career.js';
import { logger } from '../../core/logger.js';
import { activeArabicVersion, arabicIndex, arabicView, heldArabicIndex, knownActiveArabicVersion } from './footballers.arabic.js';
import { activeGreekVersion, greekIndex, greekView } from './footballers.greek.js';
import { awaitFootballerNames, footballerNamesOf, installFootballerNames, stopAwaitingFootballerNames } from './footballers.names.js';
import { activeRussianVersion, heldRussianIndex, knownActiveRussianVersion, russianIndex, russianView } from './footballers.russian.js';
import { footballersRepo } from './footballers.repo.js';
import { footballersService } from './footballers.service.js';
import { activeSpellings, heldSpellings, type Spellings } from './footballers.spellings.js';
import { MATCHER_VERSION, type Universe } from './footballers.universe.js';

/** How often a replica checks for a newer footballer release or Greek version. */
export const FOOTBALLER_NAMES_REFRESH_MS = 10 * 60_000;
/** After a failed or partial load the next try comes sooner, doubling from the first delay up to the last. */
export const FOOTBALLER_NAMES_RETRY_MS = [5_000, 300_000] as const;
/**
 * How long typos stay held back for names that have not loaded. A read that never settles must not switch typos off for
 * the life of the process: past this the matchers judge without the veto (as before it existed) until the names land.
 */
export const FOOTBALLER_NAMES_GATE_MS = 120_000;
/** A load step that has not settled by now counts as failed (it may still finish: a later refresh then finds it cached). */
export const FOOTBALLER_NAMES_STEP_MS = 60_000;

let loaded: { release: string; greek: string | null; spellings: string | null } | null = null;
let started = false;
let gateOpenUntil = 0;
// Refreshes may overlap (a stalled load must not block the next one): only a refresh started after the one that
// installed may install, so a slow older load never replaces a newer release.
let refreshes = 0;
let installedBy = 0;
let failures = 0;
let complete = false;
let retry: NodeJS.Timeout | null = null;

function within<T>(work: Promise<T>, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} did not settle`)), FOOTBALLER_NAMES_STEP_MS);
    timer.unref();
    work.then((value) => { clearTimeout(timer); resolve(value); }, (error: unknown) => { clearTimeout(timer); reject(error); });
  });
}

/**
 * The Greek names to read Greek texts with. `ok: false` when an active version could not be read or loaded: Greek
 * typos are then held back ('loading') while the gate is open, and judged without the veto after it.
 */
async function greekNames(release: Universe): Promise<{ version: string | null; view: Universe | 'loading' | null; ok: boolean }> {
  // Decided when the step fails, not before it (a step may take up to FOOTBALLER_NAMES_STEP_MS).
  const failed = () => ({ version: null, view: Date.now() < gateOpenUntil ? ('loading' as const) : null, ok: false });
  let version: string | null;
  try {
    version = await within(activeGreekVersion(), 'Active Greek names version');
  } catch (error) {
    // A database without the Greek tables has no Greek names (the release before they ship).
    if ((error as { code?: string }).code === '42P01') return { version: null, view: null, ok: true };
    logger.warn({ err: error }, 'Active Greek names version could not be read; retrying');
    return failed();
  }
  if (!version) return { version: null, view: null, ok: true };
  try {
    return { version, view: greekView(release, await within(greekIndex(version), 'Greek footballer names')), ok: true };
  } catch (error) {
    logger.warn({ err: error, version }, 'Greek footballer names could not be loaded; retrying');
    return failed();
  }
}

/** Every way the names are misspelt. Unreadable, the last list read stays (or none) and the refresh is retried. */
async function spellingList(): Promise<{ list: Spellings | null; ok: boolean }> {
  try {
    return { list: await within(activeSpellings(), 'Footballer spellings'), ok: true };
  } catch (error) {
    logger.warn({ err: error }, 'Footballer spellings could not be loaded; retrying');
    return { list: heldSpellings(), ok: false };
  }
}

/**
 * Names of one script, loaded on the first text in it (a process may never see one) and from then on kept up to date:
 * while a newer version loads, or cannot be loaded, the last one is read.
 */
const wanted = new Set<() => Promise<unknown>>();
function onFirstText(script: string, { version, held, load }: { version: () => string | null; held: (version: string, release: Universe) => Universe | null; load: () => Promise<unknown> }): (release: Universe) => Universe | null {
  let askedAt = 0;
  let last: { release: Universe; view: Universe } | null = null;
  return (release) => {
    const active = version();
    const view = active ? held(active, release) : null;
    if (view) last = { release, view };
    else if (!active) last = null;
    if (!view && Date.now() - askedAt > FOOTBALLER_NAMES_STEP_MS) {
      askedAt = Date.now();
      wanted.add(load);
      void load().catch((error: unknown) => logger.warn({ err: error }, `${script} footballer names could not be loaded`));
    }
    return view ?? (last?.release === release ? last.view : null);
  };
}
const russianNames = onFirstText('Russian', {
  version: knownActiveRussianVersion,
  held: (version, release) => { const index = heldRussianIndex(version); return index ? russianView(release, index) : null; },
  load: async () => { const version = await activeRussianVersion(); if (version) await russianIndex(version); },
});
const arabicNames = onFirstText('Arabic', {
  version: knownActiveArabicVersion,
  held: (version, release) => { const index = heldArabicIndex(version); return index ? arabicView(release, index) : null; },
  load: async () => { const version = await activeArabicVersion(); if (version) await arabicIndex(version); },
});

/** True when the names are complete (nothing pending): no early retry is needed. */
async function refresh(): Promise<boolean> {
  const seq = ++refreshes;
  try {
    const releaseId = await within(footballersRepo.newestRelease(MATCHER_VERSION), 'Newest footballer release');
    if (!releaseId) {
      if (installedBy === 0) {
        logger.warn('No footballer release: answer matchers run without the name veto');
        installFootballerNames(null);
      }
      return true;
    }
    const universe = await within(footballersService.universe(releaseId), 'Footballer release');
    for (const load of wanted) void load().catch((error: unknown) => logger.warn({ err: error }, 'Footballer names of a script could not be refreshed'));
    let waiting = true;
    const reading = spellingList().finally(() => { waiting = false; });
    const greek = await greekNames(universe);
    const namesWith = (list: Spellings | null) => footballerNamesOf(universe, greek.view, { pendingUntil: gateOpenUntil, russian: () => russianNames(universe), arabic: () => arabicNames(universe), spellings: list });
    // The first names of a process do not wait for the spelling list.
    if (waiting && installedBy === 0) installFootballerNames(namesWith(heldSpellings()));
    const spellings = await reading;
    const version = spellings.list?.version ?? null;
    const pilot = config.NODE_ENV === 'staging' && config.FOOTBALL_CAREER_PILOT === 'on';
    if (!pilot && greek.ok && loaded?.release === releaseId && loaded.greek === greek.version && loaded.spellings === version) return spellings.ok;
    // A failed Greek refresh keeps the complete install of this release (and is retried).
    if (!greek.ok && loaded?.release === releaseId) return false;
    if (seq < installedBy) return true;
    let names = namesWith(spellings.list);
    if (pilot) {
      const { sql } = await import('../../db/index.js');
      const rows = await within(careerSpellings(sql), 'Career spellings').catch(() => []);
      if (seq < installedBy) return true;
      if (rows.length) names = withCareerVeto(names, universe, rows);
    }
    installFootballerNames(names);
    installedBy = seq;
    loaded = greek.ok ? { release: releaseId, greek: greek.version, spellings: version } : null;
    logger.info({ releaseId, greek: greek.version, spellings: version, complete: greek.ok && spellings.ok }, 'Footballer names loaded for the answer matchers');
    return greek.ok && spellings.ok;
  } catch (error) {
    logger.warn({ err: error }, 'Footballer names could not be loaded; retrying');
    return false;
  }
}

function run(): void {
  void refresh().then((done) => {
    if (done) {
      complete = true;
      failures = 0;
      return;
    }
    if (retry) return;
    const [first, last] = FOOTBALLER_NAMES_RETRY_MS;
    const delay = Math.min(last, first * 2 ** failures);
    failures += 1;
    retry = setTimeout(() => { retry = null; run(); }, delay);
    retry.unref();
  });
}

/** Readiness: a new server takes players once it reads misspelt names as the servers beside it do. */
export const footballerNamesComplete = (): boolean => complete;

/**
 * Loads the newest footballer release (shared with the word games through footballersService) and the active Greek
 * names at boot, then checks for newer ones on a timer: every replica converges on the same names within one interval.
 * Until the first load lands no matcher forgives a typo (exact answers count at once), for at most
 * FOOTBALLER_NAMES_GATE_MS; a failed load is retried within seconds, backing off to minutes.
 */
export function startFootballerNamesLoader(): void {
  if (started) return;
  started = true;
  gateOpenUntil = Date.now() + FOOTBALLER_NAMES_GATE_MS;
  awaitFootballerNames();
  run();
  setTimeout(() => {
    if (loaded) return;
    logger.warn('Footballer names not fully loaded: answer matchers forgive typos without the name veto until they are');
    stopAwaitingFootballerNames();
    // A partial install holds Greek typos back: install again without that hold.
    if (installedBy > 0) run();
  }, FOOTBALLER_NAMES_GATE_MS).unref();
  setInterval(run, FOOTBALLER_NAMES_REFRESH_MS).unref();
}
