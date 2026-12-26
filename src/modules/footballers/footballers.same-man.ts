import { logger } from '../../core/logger.js';
import { sql, withStatementTimeout } from '../../db/index.js';
import type { UniversePlayer } from './footballers.universe.js';

/**
 * Footballers the release holds twice, by the links Tic Tac Toe's answers keep between two records of one man. A release
 * id is a record's own id, or its Wikidata number for a footballer who had no record. The number written on a legend's
 * card is not checked, so it links nobody; nor does a link between men born years apart.
 */
export async function recordsOfOneMan(): Promise<string[][]> {
  try {
    const links = await withStatementTimeout((tx) => (tx as unknown as typeof sql)<Array<{ ids: string[] }>>`
      SELECT array_remove(ARRAY[s.id::text, c.id::text, CASE WHEN s.transfermarkt_id LIKE 'legend:%' THEN NULL ELSE 'wd:' || s.wikidata_id END,
                                CASE WHEN c.transfermarkt_id LIKE 'legend:%' THEN NULL ELSE 'wd:' || c.wikidata_id END], NULL) AS ids
        FROM football_grid_judge_player_identities i JOIN football_grid_judge_versions v ON v.id = i.judge_version_id AND v.status = 'active'
        JOIN football_players s ON s.id = i.stub_player_id JOIN football_players c ON c.id = i.canonical_player_id
       WHERE s.date_of_birth IS NULL OR c.date_of_birth IS NULL
          OR abs(extract(year FROM s.date_of_birth) - extract(year FROM c.date_of_birth)) <= 1`);
    return joined(links.map((link) => link.ids));
  } catch (error) {
    logger.warn({ err: error }, 'Second records of footballers could not be read: each is judged by his own names');
    return [];
  }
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
