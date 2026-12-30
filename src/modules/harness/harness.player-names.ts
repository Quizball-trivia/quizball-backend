import { sql } from '../../db/index.js';

// The names players of a match go by: cut out of what a reader is shown, and out of what it answers. Kept nowhere for that.

type Db = typeof sql;

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Pure: a text without the names the players of that match go by. Languages that hang an ending on a name are Georgian and Turkish, for two. */
export function withoutNames(text: string, names: readonly string[]): string {
  return [...names].map((n) => n.normalize('NFKC').trim()).filter((n) => n.length >= 2).sort((a, b) => b.length - a.length)
    .reduce((t, n) => t.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escaped(n)}${n.length >= 4 ? "['’]?[\\p{L}\\p{M}]{0,4}" : ''}(?![\\p{L}\\p{N}])`, 'giu'), '[player]'), text);
}

/** Who sat in these matches, computer players too: by match. */
export async function namesIn(tx: Db, matches: readonly string[]): Promise<Map<string, string[]>> {
  const ids = [...new Set(matches)];
  if (ids.length === 0) return new Map();
  const rows = await tx<Array<{ id: string; names: string[] }>>`
    SELECT m.id::text AS id, array_agg(DISTINCT u.nickname) AS names FROM (
        SELECT match_id AS id, user_id FROM room_seats WHERE match_id = ANY(${ids}::uuid[]) UNION SELECT match_id, user_id FROM duel_participants WHERE match_id = ANY(${ids}::uuid[])
        UNION SELECT match_id, user_id FROM match_players WHERE match_id = ANY(${ids}::uuid[]) UNION SELECT match_id, user_id FROM football_grid_participants WHERE match_id = ANY(${ids}::uuid[])) m
      JOIN users u ON u.id = m.user_id WHERE u.nickname IS NOT NULL GROUP BY 1`;
  return new Map(rows.map((r) => [r.id, r.names]));
}
