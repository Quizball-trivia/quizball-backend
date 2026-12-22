import type postgres from 'postgres';
import { aggregateRules } from '../open-answers/career-facts.js';

// Only a sealed version's reviewed, still-current list can turn a missing member
// into a refusal. A player's complete family and a clue's full list are duals.
// Bind by criterion id, never by a translated label or a similarly named club.
export async function coveredMiss(db: postgres.Sql, version: string, player: string, row: string, column: string) {
  const [miss] = await db<{ scope: 'list' | 'career' }[]>`
    SELECT cert.scope FROM football_grid_criterion_bindings b
    JOIN football_grid_criterion_definitions d ON d.id=b.definition_id
    JOIN football_grid_coverage cert ON cert.judge_version_id=b.judge_version_id
      AND cert.family=d.family AND cert.expires_at>now()
      AND ((cert.scope='list' AND cert.subject_id=d.id)
        OR (cert.scope='career' AND cert.subject_id=${player}))
    JOIN football_grid_judge_players jp ON jp.judge_version_id=b.judge_version_id
      AND jp.football_player_id=${player}
    WHERE b.judge_version_id=${version} AND b.status='bound' AND b.criterion_id IN (${row},${column})
      AND NOT EXISTS (SELECT 1 FROM football_grid_criterion_players cp
        WHERE cp.judge_version_id=b.judge_version_id AND cp.definition_id=b.definition_id
          AND cp.football_player_id=jp.football_player_id)
    LIMIT 1`;
  return miss?.scope ?? null;
}

/**
 * The clue of a square that the footballer's dated career makes impossible, or null when nothing rules one out. The row
 * is bound to the identity it was computed for, and a clue his answer list or a match sheet proves is never overruled.
 */
export async function ruledOutClue(db: postgres.Sql, version: string, player: string, source: string, dob: string,
  row: string, column: string): Promise<string | null> {
  // A clue like "three major leagues" is proven by match sheets of its parts.
  const parts = [row, column].flatMap(key => (aggregateRules.get(key)?.keys ?? []).map(part => ({ key, part, minimum: aggregateRules.get(key)!.minimum })));
  const [ruled] = await db<{ clue: string }[]>`
    SELECT c.clue_key AS clue FROM football_grid_ruled_out r
    JOIN football_players p ON p.id=r.player_id AND p.transfermarkt_id::text=r.source_id AND p.date_of_birth=r.dob
      AND p.data_quality_status='usable'
    JOIN football_grid_ruled_out_clues c ON c.clue_key IN (${row},${column})
    WHERE r.player_id=${player} AND r.source_id=${source} AND r.dob=${dob} AND r.expires_at>now()
      AND CASE WHEN c.bit<length(r.clues) THEN get_bit(r.clues,c.bit)=1 ELSE false END
      AND NOT EXISTS (SELECT 1 FROM football_grid_criterion_players cp
        JOIN football_grid_criterion_definitions d ON d.id=cp.definition_id
        WHERE cp.judge_version_id=${version} AND cp.football_player_id=r.player_id AND d.entity_ref=c.clue_key
          AND d.entity_ref IN (${row},${column})) -- without it every definition is probed: too slow for a player not in memory
      AND NOT EXISTS (SELECT 1 FROM football_career_snapshot s
        WHERE s.judge_version_id=${version} AND s.player_id=r.player_id AND s.source_id=r.source_id AND s.dob=r.dob
          AND s.expires_at>now() AND (s.proof ?| ARRAY[c.clue_key,'staging:'||c.clue_key]
            OR EXISTS (SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(parts)}::text::jsonb) x(key text,part text,minimum int)
              WHERE x.key=c.clue_key AND s.proof ?| ARRAY[x.part,'staging:'||x.part] GROUP BY x.key HAVING count(*)>=max(x.minimum))))
    ORDER BY c.bit LIMIT 1`;
  return ruled?.clue ?? null;
}

/**
 * A lookup nobody waits for longer than this. The database ends it too: a promise that is only abandoned keeps its
 * connection, and a dozen of them would leave none for the web search and the decision.
 */
export const READ_MS = 250;
export const boundedRead = <T>(db: postgres.Sql, read: (tx: postgres.Sql) => Promise<T>): Promise<T> =>
  db.begin(async (transaction) => {
    const tx = transaction as unknown as postgres.Sql;
    await tx`SELECT set_config('statement_timeout', ${String(READ_MS)}, true)`;
    return read(tx);
  }) as Promise<T>;

/** The clues of a square any record of ours speaks for. A reason to doubt a refusal, never enough to accept an answer. */
export async function supportedClues(db: postgres.Sql, version: string, player: string, row: string, column: string): Promise<string[]> {
  const parts = [row, column].flatMap(key => (aggregateRules.get(key)?.keys ?? []).map(part => ({ key, part, minimum: aggregateRules.get(key)!.minimum })));
  const rows = await boundedRead(db, (tx) => tx<{ key: string }[]>`
    SELECT k.key FROM (VALUES (${row}::text), (${column}::text)) k(key)
    WHERE EXISTS (SELECT 1 FROM football_grid_criterion_definitions d JOIN football_grid_criterion_players cp ON cp.definition_id=d.id
        WHERE d.entity_ref=k.key AND cp.judge_version_id=${version} AND cp.football_player_id=${player})
      OR EXISTS (SELECT 1 FROM football_career_snapshot s
        WHERE s.judge_version_id=${version} AND s.player_id=${player} AND s.expires_at>now()
          AND (s.proof ?| ARRAY[k.key,'staging:'||k.key]
            OR EXISTS (SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(parts)}::text::jsonb) x(key text,part text,minimum int)
              WHERE x.key=k.key AND s.proof ?| ARRAY[x.part,'staging:'||x.part] GROUP BY x.key HAVING count(*)>=max(x.minimum))))`);
  return rows.map(({ key }) => key);
}
