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
const ROOM = "'^room:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'";
/** The match of a Draft report, the cast behind its own test: the planner may join before it filters. */
const matchOf = (item: string) => `CASE WHEN ${item} ~ ${ROOM} THEN substring(${item} FROM 6)::uuid END`;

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
      JOIN room_matches m ON m.id = ${tx.unsafe(matchOf('i.item_id'))} AND m.game = 'draft' AND m.status = 'completed'
     WHERE i.game = 'draft' AND i.shelf = ${NO_ITEM} AND i.decided_by IS NULL AND i.state IN ('waiting', 'person')
       AND c.closed_at IS NULL AND c.class = 'fact_or_question_wrong' AND c.name IS NOT NULL AND c.route = 'person' AND c.report_id IS NOT NULL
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
        state = CASE WHEN p.decided_by IS NULL AND p.state = 'waiting' THEN 'person' ELSE p.state END,
        decided_at = CASE WHEN p.decided_by IS NULL AND p.state = 'waiting' THEN now() ELSE p.decided_at END`;
    await tx`UPDATE harness.report_complaints SET shelf = 'picks', item_id = ${to}, touched_at = now() WHERE id = ${r.complaint}`;
    moved += 1;
    await tx`UPDATE harness.report_items i SET state = 'fine', said = ${`Moved to the pick it names: ${pick.name}. Closed by rule moved-to-pick, not judged`}, decided_at = now(), decided_by = ${MOVED}
      WHERE game = 'draft' AND shelf = ${NO_ITEM} AND item_id = ${r.item_id} AND decided_by IS NULL
        AND NOT EXISTS (SELECT 1 FROM harness.report_complaints c WHERE c.game = i.game AND c.shelf = i.shelf AND c.item_id = i.item_id AND c.closed_at IS NULL)
        -- Nor while words of it wait for the reader, or a report of it is not read yet.
        AND NOT EXISTS (SELECT 1 FROM harness.report_words w WHERE w.game = i.game AND w.shelf = i.shelf AND w.item_id = i.item_id AND w.taken_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM game_reports g WHERE g.game = 'draft' AND g.about = i.item_id AND g.read_at IS NULL)`;
  }
  return moved;
}

/** One line of the preview: what the finder would do with one open complaint of a Draft match report. No word of a player. */
export interface FinderLine { item: string; at: string; complaint: string; class: string; would: 'move' | 'no name' | 'no pick named' | 'not fact'; pick: string | null }

/**
 * What findDraftPicks would do with the open complaints of Draft match reports of the last `days` days, one line each, and
 * nothing written. The pick is shown by its footballer as the match has him (our own content), never the name the player
 * wrote.
 */
export async function previewDraftPicks(tx: Db, days = 30): Promise<FinderLine[]> {
  const rows = await tx<Array<{ complaint: string; class: string; name: string | null; item_id: string; at: Date; state: unknown }>>`
    SELECT c.id::text AS complaint, c.class, c.name, i.item_id, i.last_at AS at, m.state
      FROM harness.report_items i JOIN harness.report_complaints c ON c.game = i.game AND c.shelf = i.shelf AND c.item_id = i.item_id
      LEFT JOIN room_matches m ON m.id = ${tx.unsafe(matchOf('i.item_id'))} AND m.game = 'draft' AND m.status = 'completed'
     WHERE i.game = 'draft' AND i.shelf = ${NO_ITEM} AND c.closed_at IS NULL AND i.last_at > now() - make_interval(days => ${days})
       AND i.decided_by IS NULL AND i.state IN ('waiting', 'person')
     ORDER BY i.last_at DESC, c.id LIMIT 500`;
  return rows.map((r) => {
    const line = { item: r.item_id, at: r.at.toISOString(), complaint: r.complaint, class: r.class, pick: null as string | null };
    if (r.class !== 'fact_or_question_wrong') return { ...line, would: 'not fact' as const };
    if (!r.name?.trim()) return { ...line, would: 'no name' as const };
    const pick = namedPick(draftPicks(r.state), r.name);
    return pick ? { ...line, would: 'move' as const, pick: `${pick.name} (${pick.id})` } : { ...line, would: 'no pick named' as const };
  });
}
