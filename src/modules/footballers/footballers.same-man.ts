import { sql } from '../../db/index.js';
import type { UniversePlayer } from './footballers.universe.js';

/**
 * Footballers a release, a version of its Russian, Greek or Arabic names, or Pass Chain's pool holds under several ids.
 * Written once with it (footballer_same_man), so every server joins the same records. A failed read is thrown: the load fails and is tried
 * again, for a server that joined nobody would judge unlike the others until its restart.
 */
export async function recordsOfOneMan(kind: 'release' | 'ru' | 'el' | 'ar' | 'pass_chain', version: string): Promise<string[][]> {
  const links = await sql<Array<{ pid: string; same_as: string }>>`
    SELECT pid, same_as FROM footballer_same_man WHERE kind = ${kind} AND version = ${version} ORDER BY pid, same_as`;
  return joined(links.map((link) => [link.pid, link.same_as]));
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
