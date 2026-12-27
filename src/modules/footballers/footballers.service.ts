import { logger } from '../../core/logger.js';
import { footballersRepo } from './footballers.repo.js';
import { recordsOfOneMan, sharedNames } from './footballers.same-man.js';
import { loadPlayerIndex, MATCHER_VERSION, type Universe } from './footballers.universe.js';

export class FootballersError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** A deploy window can need the old release and the new one at once; nothing needs a third. */
const MAX_HELD = 2;
const held = new Map<string, Promise<Universe>>();
/** Loads under way: whoever asks for a release meanwhile shares its load, also when it was let go before it was there. */
const loading = new Map<string, Promise<Universe>>();
/** Every release somebody in this process still reads, let go here or not: it is never loaded a second time beside itself. */
const inUse = new Map<string, WeakRef<Universe>>();

const inMemory = (releaseId: string): Universe | undefined => inUse.get(releaseId)?.deref();

/** Most recently used last. */
function keep(releaseId: string, universe: Promise<Universe>): void {
  held.delete(releaseId);
  held.set(releaseId, universe);
  for (const id of held.keys()) {
    if (held.size <= MAX_HELD) break;
    held.delete(id);
  }
}

/** More changes than this under one load is no longer bad luck. */
const READS = 3;

/** A release may be grown in place, in one transaction, while its pages are read: then they are read again. */
async function playersOf(releaseId: string) {
  let release = await footballersRepo.release(releaseId);
  for (let read = 1; ; read += 1) {
    if (!release) throw new FootballersError('wordgame_release_missing');
    // Content names the matcher it was checked with: a different matcher could judge the same text differently.
    if (release.matcher_version !== MATCHER_VERSION) throw new FootballersError('wordgame_release_matcher');
    const players = await footballersRepo.players(releaseId);
    const after = await footballersRepo.release(releaseId);
    if (after?.fingerprint === release.fingerprint && after.players === release.players) {
      if (players.length !== release.players) throw new FootballersError('wordgame_release_incomplete');
      return players;
    }
    if (read === READS) throw new FootballersError('wordgame_release_changing');
    release = after;
  }
}

async function load(releaseId: string): Promise<Universe> {
  const started = Date.now();
  const players = await playersOf(releaseId);
  const universe = await loadPlayerIndex(releaseId, sharedNames(players, await recordsOfOneMan(`release ${releaseId}`, () => loadAgain(releaseId))), 'latin');
  inUse.set(releaseId, new WeakRef(universe));
  logger.info({ releaseId, players: universe.size, ms: Date.now() - started }, 'Word game release loaded');
  return universe;
}

function loadOnce(releaseId: string): Promise<Universe> {
  const running = loading.get(releaseId);
  if (running) return running;
  const universe = load(releaseId).finally(() => { loading.delete(releaseId); });
  loading.set(releaseId, universe);
  return universe;
}

/** The release held stays in use until the new one is there. Never beside a load still running: a release is large. */
async function loadAgain(releaseId: string): Promise<void> {
  await (held.get(releaseId) ?? loading.get(releaseId));
  if (!held.has(releaseId)) {
    // Whoever asks for it next gets it with the records, not the copy somebody may still read.
    inUse.delete(releaseId);
    return;
  }
  const universe = loadOnce(releaseId);
  await universe;
  if (held.has(releaseId)) held.set(releaseId, universe);
}

export const footballersService = {
  /**
   * The footballers of exactly this release, loaded once per process. Never "the newest": a match or a day is judged
   * against the release it names, on every replica. A failed load is not remembered.
   */
  universe(releaseId: string): Promise<Universe> {
    const there = inMemory(releaseId);
    const universe = held.get(releaseId) ?? (there ? Promise.resolve(there) : loadOnce(releaseId).catch((error) => {
      held.delete(releaseId);
      throw error;
    }));
    keep(releaseId, universe);
    return universe;
  },

  /** The same without waiting, for a run's transaction: undefined while this process does not have it. */
  held(releaseId: string): Universe | undefined {
    const there = inMemory(releaseId);
    if (there) keep(releaseId, held.get(releaseId) ?? Promise.resolve(there));
    return there;
  },

  /** Tests only. */
  forget(): void {
    held.clear();
    inUse.clear();
  },
};
