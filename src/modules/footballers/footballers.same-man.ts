import { logger } from '../../core/logger.js';
import { withStatementTimeout, type sql } from '../../db/index.js';
import type { UniversePlayer } from './footballers.universe.js';

/** The list of links this code judges by. Raised together with a migration that freezes the next one, never by itself. */
export const SAME_MAN_VERSION = 1;

/** A game waits this long for the list, and no longer: without it a man's records are read as they were before the list. */
export const SAME_MAN_WAIT_MS = 2_000;
export const SAME_MAN_AGAIN_MS = 30_000;
const SAME_MAN_GIVE_UP_MS = 15_000;

let list: string[][] | null = null;
let asked: { at: number; done: Promise<void> } | null = null;
let again: NodeJS.Timeout | null = null;
/** What was loaded without the list: loaded once more when it is there. */
const without = new Map<string, () => Promise<unknown>>();

const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref(); });

async function readList(): Promise<string[][]> {
  const read = withStatementTimeout((tx) => (tx as unknown as typeof sql)<Array<{ pid: string | null; same_as: string | null }>>`
    SELECT s.pid, s.same_as FROM footballer_same_man_maps m LEFT JOIN footballer_same_man s ON s.version = m.version
     WHERE m.version = ${SAME_MAN_VERSION} ORDER BY s.pid, s.same_as`);
  const links = await Promise.race([read, pause(SAME_MAN_GIVE_UP_MS).then(() => { throw new Error('footballer_same_man_timeout'); })]);
  if (links.length === 0) throw new Error('footballer_same_man_missing');
  return joined(links.flatMap(({ pid, same_as: sameAs }) => (pid && sameAs ? [[pid, sameAs]] : [])));
}

async function ask(): Promise<void> {
  try {
    list = await readList();
  } catch (error) {
    logger.warn({ err: error, waiting: without.size }, 'Footballers with two records could not be read: the games go on without them; asking again');
    again = setTimeout(() => { again = null; start(); }, SAME_MAN_AGAIN_MS);
    again.unref();
    return;
  } finally {
    asked = null;
  }
  void catchUp();
}

/** One after another: each can be a whole release of footballers. */
async function catchUp(): Promise<void> {
  for (const [what, load] of [...without]) {
    without.delete(what);
    try {
      await load();
      logger.info({ what }, 'Loaded again with the footballers who have two records');
    } catch (error) {
      logger.warn({ err: error, what }, 'Could not be loaded again with the footballers who have two records; it stays as it is');
    }
  }
}

function start(): { at: number; done: Promise<void> } {
  asked ??= { at: Date.now(), done: ask() };
  return asked;
}

/**
 * Footballers the name games hold under several ids: one frozen list (footballer_same_man) for every release, every
 * alphabet and Pass Chain, read once per process. It never keeps a game from loading: while it cannot be read, or not in
 * time, the caller gets an empty list, and `loadAgain` is called when it is there. `what` names what the caller loads.
 */
export async function recordsOfOneMan(what: string, loadAgain: () => Promise<unknown>): Promise<string[][]> {
  if (!list && !again) {
    const { at, done } = start();
    const left = at + SAME_MAN_WAIT_MS - Date.now();
    if (left > 0) await Promise.race([done, pause(left)]);
  }
  if (list) return list;
  without.set(what, loadAgain);
  return [];
}

/** Whether the list has been read: a script that writes content needs it, a game does not. */
export const sameManKnown = (): boolean => list !== null;

/** Tests only. */
export function forgetSameMan(): void {
  list = null;
  asked = null;
  if (again) clearTimeout(again);
  again = null;
  without.clear();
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
