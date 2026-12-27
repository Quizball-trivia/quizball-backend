import { createDeadlineGuard } from '../../core/deadline-guard.js';
import { logger } from '../../core/logger.js';
import { withStatementTimeout, type sql } from '../../db/index.js';
import type { UniversePlayer } from './footballers.universe.js';

/** The list of links this code judges by. Raised together with a migration that freezes the next one, never by itself. */
export const SAME_MAN_VERSION = 1;

/** A game waits this long for the list, and no longer: without it a man's records are read as they were before the list. */
export const SAME_MAN_WAIT_MS = 2_000;
export const SAME_MAN_AGAIN_MS = 30_000;
/** A read that never answers is given up then: its connection may be gone, and a new question goes out over another. Three at most. */
export const SAME_MAN_GIVE_UP_MS = 600_000;
const MOST_UNANSWERED = 3;
/** A whole release loads in about a minute at worst. */
const LOAD_AGAIN_DEADLINE_MS = 180_000;
/** After this many failures in a row it rests between tries: the database is in trouble, but it comes back. */
const LOAD_AGAIN_TRIES = 5;
export const LOAD_AGAIN_REST_MS = 900_000;

let list: string[][] | null = null;
let asked: { at: number; done: Promise<void> } | null = null;
let timer: NodeJS.Timeout | null = null;
const unanswered = new Set<Promise<unknown>>();
/** What was loaded without the list: loaded once more when it is there. */
const without = new Map<string, { load: () => Promise<unknown>; notYet: () => boolean; tries: number; from: number }>();
const loads = createDeadlineGuard((what) => new Error(`same_man_load_again_timeout:${what}`));
let loadedAgain = 0;

const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref(); });
function later(work: () => unknown): void {
  timer = setTimeout(() => { timer = null; work(); }, SAME_MAN_AGAIN_MS);
  timer.unref();
}

// One question at a time, also when it hangs: each would hold a place at the database.
async function ask(): Promise<void> {
  const slow = setTimeout(() => { logger.warn({ waiting: without.size }, 'Footballers with two records do not answer: the games go on without them'); }, SAME_MAN_WAIT_MS);
  slow.unref();
  let giveUp: NodeJS.Timeout | undefined;
  try {
    const read = withStatementTimeout((tx) => (tx as unknown as typeof sql)<Array<{ pid: string | null; same_as: string | null }>>`
      SELECT s.pid, s.same_as FROM footballer_same_man_maps m LEFT JOIN footballer_same_man s ON s.version = m.version
       WHERE m.version = ${SAME_MAN_VERSION} ORDER BY s.pid, s.same_as`);
    unanswered.add(read);
    const answered = () => { unanswered.delete(read); };
    read.then(answered, answered);
    const links = await Promise.race([read, new Promise<never>((_resolve, reject) => {
      giveUp = setInterval(() => { if (unanswered.size < MOST_UNANSWERED) reject(new Error('footballer_same_man_no_answer')); }, SAME_MAN_GIVE_UP_MS);
      giveUp.unref();
    })]);
    if (links.length === 0) throw new Error('footballer_same_man_missing');
    list = joined(links.flatMap(({ pid, same_as: sameAs }) => (pid && sameAs ? [[pid, sameAs]] : [])));
  } catch (error) {
    logger.warn({ err: error, waiting: without.size }, 'Footballers with two records could not be read: the games go on without them; asking again');
    later(start);
    return;
  } finally {
    clearTimeout(slow);
    clearInterval(giveUp);
    asked = null;
  }
  void catchUp();
}

/** One after another: each can be a whole release of footballers. One that fails is tried again; until then it stays as it was. */
async function catchUp(): Promise<void> {
  for (const [what, entry] of [...without]) {
    // One that passed the deadline may still end well: it counts then, and until then nothing starts beside it.
    if (loads.stuck(what) || entry.notYet() || Date.now() < entry.from) continue;
    try {
      await loads.run(what, LOAD_AGAIN_DEADLINE_MS, async () => {
        await entry.load();
        without.delete(what);
        loadedAgain += 1;
        logger.info({ what }, 'Loaded again with the footballers who have two records');
      });
    } catch (error) {
      entry.tries += 1;
      if (entry.tries >= LOAD_AGAIN_TRIES) entry.from = Date.now() + LOAD_AGAIN_REST_MS;
      logger.warn({ err: error, what, tries: entry.tries }, 'Could not be loaded again with the footballers who have two records');
    }
  }
  if (without.size > 0) later(catchUp);
}

function start(): { at: number; done: Promise<void> } {
  asked ??= { at: Date.now(), done: ask() };
  return asked;
}

/**
 * Footballers the name games hold under several ids: one frozen list (footballer_same_man) for every release, every
 * alphabet and Pass Chain, read once per process. It never keeps a game from loading: while it cannot be read, or not in
 * time, the caller gets an empty list, and `loadAgain` is called when it is there. `what` names what the caller loads;
 * `notYet`: its first load was given up but still runs, so there is nothing to load again so far.
 * A match under way keeps the names it began with.
 */
export async function recordsOfOneMan(what: string, loadAgain: () => Promise<unknown>, notYet: () => boolean = () => false): Promise<string[][]> {
  if (!list && !timer) {
    const { at, done } = start();
    const left = at + SAME_MAN_WAIT_MS - Date.now();
    if (left > 0) await Promise.race([done, pause(left)]);
  }
  if (list) return list;
  without.set(what, { load: loadAgain, notYet, tries: 0, from: 0 });
  return [];
}

/** Grows with everything loaded again: whoever keeps a release or a directory asks for it anew then. */
export const timesLoadedAgain = (): number => loadedAgain;

/** For scripts that write content: they need the list, a game does not. */
export async function needRecordsOfOneMan(): Promise<void> {
  await recordsOfOneMan('script', async () => undefined);
  if (!list) throw new Error('Which footballers have two records could not be read: nothing can be checked');
}

/** Tests only. */
export function forgetSameMan(): void {
  list = null;
  asked = null;
  if (timer) clearTimeout(timer);
  timer = null;
  without.clear();
  unanswered.clear();
}

/** Lists that share an id are one man's. */
export function joined(links: ReadonlyArray<readonly string[]>): string[][] {
  const groupOf = new Map<string, Set<string>>();
  for (const ids of links) {
    const group = new Set([...ids, ...ids.flatMap((id) => [...(groupOf.get(id) ?? [])])]);
    for (const id of group) groupOf.set(id, group);
  }
  return [...new Set(groupOf.values())].map((group) => [...group]);
}

/**
 * Every record of a man is also called what his other records are called, is as well known as the best known of them,
 * and names them all (`records`, the best-known one first).
 */
export function withSharedNames<Row extends { aliases: readonly string[]; fame: number }>(
  rows: Row[],
  groups: ReadonlyArray<readonly string[]>,
  idOf: (row: Row) => string,
  namesOf: (row: Row) => string[],
): Array<Row & { records?: readonly string[] }> {
  if (groups.length === 0) return rows;
  const wanted = new Set(groups.flat());
  const held = new Map(rows.filter((row) => wanted.has(idOf(row))).map((row) => [idOf(row), row]));
  const shared = new Map<string, { aliases: string[]; fame: number; records: string[] }>();
  for (const group of groups) {
    const men = group.flatMap((id) => held.get(id) ?? []);
    if (men.length < 2) continue;
    const names = [...new Set(men.flatMap((man) => [...namesOf(man), ...man.aliases]))];
    const records = [...men].sort((a, b) => b.fame - a.fame || (idOf(a) < idOf(b) ? -1 : 1)).map(idOf);
    const fame = Math.max(...men.map((man) => man.fame));
    for (const man of men) {
      const own = new Set([...namesOf(man), ...man.aliases]);
      shared.set(idOf(man), { aliases: [...man.aliases, ...names.filter((name) => !own.has(name))], fame, records });
    }
  }
  return rows.map((row) => { const his = shared.get(idOf(row)); return his ? { ...row, ...his } : row; });
}

export const sharedNames = (players: UniversePlayer[], groups: ReadonlyArray<readonly string[]>): UniversePlayer[] =>
  withSharedNames(players, groups, (row) => row.pid, (row) => [row.name, row.game]);
