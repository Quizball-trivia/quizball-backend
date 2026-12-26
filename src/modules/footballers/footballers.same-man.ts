import { sql } from '../../db/index.js';
import type { UniversePlayer } from './footballers.universe.js';

/** The list of links this code judges by. Raised together with a migration that freezes the next one, never by itself. */
export const SAME_MAN_VERSION = 1;

/**
 * Footballers the name games hold under several ids: one frozen list (footballer_same_man) for every release, every
 * alphabet and Pass Chain, so who a name means and who was played already never disagree. A failed read, or a list that is
 * not there, is thrown: the load fails and is tried again, for a server that joined nobody would judge unlike the others
 * until its restart.
 */
export async function recordsOfOneMan(): Promise<string[][]> {
  const links = await sql<Array<{ pid: string | null; same_as: string | null }>>`
    SELECT s.pid, s.same_as FROM footballer_same_man_maps m LEFT JOIN footballer_same_man s ON s.version = m.version
     WHERE m.version = ${SAME_MAN_VERSION} ORDER BY s.pid, s.same_as`;
  if (links.length === 0) throw new Error('footballer_same_man_missing');
  return joined(links.flatMap(({ pid, same_as: sameAs }) => (pid && sameAs ? [[pid, sameAs]] : [])));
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
