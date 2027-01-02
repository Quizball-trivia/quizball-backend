import type { sql } from '../../db/index.js';
import { draftPicks } from '../game-reports/game-reports.resolver.js';
import { NO_ITEM } from '../game-reports/game-reports.schemas.js';

// A report without an item names only its match. The match holds its content, so what a player says is wrong can often be
// found in it: a Draft report that names a footballer of that match is about his pick, which the two checkers can read
// (report-evidence, shelf 'picks'). Off unless reports.finder.on is true.

type Db = typeof sql;
export const FINDER_ON = 'reports.finder.on';
export const MOVED = 'rule:moved-to-pick';
const PER_STEP = 60;

/** Pure: the name as it is compared, the same way HQ matches a name to an item's lines. */
export const flat = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
/** Pure: the one pick whose footballer a complaint names; none when no pick, or two, are named so. */
export function namedPick(picks: ReadonlyArray<{ id: string; name: string }>, name: string | null): { id: string; name: string } | null {
  if (!name?.trim()) return null;
  const hits = picks.filter((p) => flat(p.name) === flat(name));
  return new Set(hits.map((p) => p.id)).size === 1 ? hits[0]! : null;
}

/**
 * Moves each open complaint of fact of a Draft match report that names one footballer of that match onto his pick, where
 * the two checkers take it up. The match's own row keeps what it cannot say more about; once nothing of it is open, it is
 * closed as moved (never as fine: nobody judged the player wrong).
 */
export async function findDraftPicks(tx: Db): Promise<number> {
  if (!(await tx`SELECT 1 FROM harness.policies WHERE key = ${FINDER_ON} AND value = 'true'::jsonb`).length) return 0;
  const rows = await tx<Array<{ complaint: string; name: string | null; item_id: string; match: string; state: unknown; first_at: Date; last_at: Date }>>`
    SELECT c.id AS complaint, c.name, i.item_id, m.id::text AS match, m.state, i.first_at, i.last_at
      FROM harness.report_items i JOIN harness.report_complaints c ON c.game = i.game AND c.shelf = i.shelf AND c.item_id = i.item_id
      JOIN room_matches m ON m.id = substring(i.item_id FROM 6)::uuid AND m.game = 'draft' AND m.status = 'completed'
     WHERE i.game = 'draft' AND i.shelf = ${NO_ITEM} AND i.item_id ~ '^room:[0-9a-f-]{36}$' AND i.decided_by IS NULL AND i.state IN ('waiting', 'person')
       AND c.closed_at IS NULL AND c.class = 'fact_or_question_wrong' AND c.name IS NOT NULL
     ORDER BY i.last_at LIMIT ${PER_STEP} FOR UPDATE OF i, c SKIP LOCKED`;
  let moved = 0;
  for (const r of rows) {
    const pick = namedPick(draftPicks(r.state), r.name);
    if (!pick) continue;
    const to = `${r.match}:${pick.id}`;
    await tx`
      INSERT INTO harness.report_items AS p (game, shelf, item_id, title, kinds, players, first_at, last_at, state, said, decided_at)
      VALUES ('draft', 'picks', ${to}, ${pick.name}, ARRAY['question_wrong'], 1, ${r.first_at}, ${r.last_at}, 'person', ${`Found in the match: a player says something about ${pick.name} is not true`}, now())
      ON CONFLICT (game, shelf, item_id) DO UPDATE SET last_at = greatest(p.last_at, excluded.last_at),
        state = CASE WHEN p.decided_by IS NULL AND p.state = 'waiting' THEN 'person' ELSE p.state END`;
    await tx`UPDATE harness.report_complaints SET shelf = 'picks', item_id = ${to}, touched_at = now() WHERE id = ${r.complaint}`;
    moved += 1;
    await tx`UPDATE harness.report_items i SET state = 'fine', said = ${`Moved to the pick it names: ${pick.name}. Closed by rule moved-to-pick, not judged`}, decided_at = now(), decided_by = ${MOVED}
      WHERE game = 'draft' AND shelf = ${NO_ITEM} AND item_id = ${r.item_id} AND decided_by IS NULL
        AND NOT EXISTS (SELECT 1 FROM harness.report_complaints c WHERE c.game = i.game AND c.shelf = i.shelf AND c.item_id = i.item_id AND c.closed_at IS NULL)`;
  }
  return moved;
}
