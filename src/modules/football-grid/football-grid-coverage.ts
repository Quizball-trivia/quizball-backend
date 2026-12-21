import type postgres from 'postgres';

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
