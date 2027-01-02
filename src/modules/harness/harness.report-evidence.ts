import type { sql } from '../../db/index.js';
import { ConflictError } from '../../core/errors.js';
import { DAY_READERS } from './harness.content-map.js';
import { readWhole, type Whole } from './harness.doubts.items.js';

type Db = typeof sql;
interface Target { game: string; shelf: string; item_id: string; report_complaint_id?: string | null }
/** Day games whose days state facts a checker can look up: not a draft of leagues, a race of names or a board of words. */
const NO_FACTS: ReadonlySet<string> = new Set(['draft', 'football-race', 'codenames']);
export const FACT_DAYS: readonly string[] = Object.keys(DAY_READERS).filter((g) => !NO_FACTS.has(g));
export const evidenceOn = async (tx: Db) => !!(await tx`SELECT 1 FROM harness.policies WHERE key = 'reports.evidence' AND value = 'true'::jsonb FOR SHARE`).length;

// No player text passes to a checker with tools. Only identified facts that still wait for a person.
export async function reportedFacts(tx: Db, limit: number) {
  if (!await evidenceOn(tx)) return [];
  return tx<Array<Target & { title: string; tags: string[]; doubt: string; read_at: string }>>`
    SELECT i.game,i.shelf,i.item_id,i.title,'{}'::text[] tags,c.id report_complaint_id,c.created_at::text read_at,
      CASE WHEN c.class = 'wrong_answer_accepted' THEN 'Check whether any accepted answer fails the stated rules.'
        ELSE 'Check all factual claims and accepted answers. A report alone is no evidence.' END AS doubt
    FROM harness.report_items i JOIN harness.report_complaints c USING(game,shelf,item_id)
    WHERE i.state = 'person' AND i.decided_by IS NULL AND c.route = 'person' AND c.closed_at IS NULL
      AND c.class IN ('fact_or_question_wrong','wrong_answer_accepted') AND c.report_id IS NOT NULL
      AND (i.shelf <> 'picks' OR c.class = 'fact_or_question_wrong')
      AND (i.shelf IN ('boards','packs','picks','room','duel','types','sky','goals')
        -- A day's fact is judged whether the day is over or not; only the day's own items, not a country's.
        OR i.shelf = 'days' AND i.game = ANY(${FACT_DAYS}::text[]) AND i.item_id ~ '^\\d{4}-\\d{2}-\\d{2}:\\d{1,2}$')
      AND NOT EXISTS (SELECT 1 FROM harness.doubt_checks d WHERE d.report_complaint_id = c.id
        AND (d.state <> 'dropped' OR d.updated_at > now() - interval '20 hours'))
      AND (SELECT count(*) FROM harness.doubt_checks d WHERE d.report_complaint_id = c.id) < 3
      AND NOT EXISTS (SELECT 1 FROM harness.doubt_checks d WHERE d.game=i.game AND d.shelf=i.shelf AND d.item_id=i.item_id AND d.state IN ('checking','wrong'))
    ORDER BY i.first_at, c.id LIMIT ${limit}`;
}

export async function stillReported(tx: Db, r: Target): Promise<boolean> {
  return !!(await tx`SELECT 1 FROM harness.report_items i JOIN harness.report_complaints c USING(game,shelf,item_id)
    WHERE c.id = ${r.report_complaint_id!} AND i.game = ${r.game} AND i.shelf = ${r.shelf} AND i.item_id = ${r.item_id}
      AND i.state = 'person' AND i.decided_by IS NULL AND c.closed_at IS NULL AND c.route = 'person' FOR UPDATE OF i,c`).length;
}

// Reconstruct both clues and every accepted name from the exact match. Never send submitted names or user IDs.
async function square(tx: Db, r: Target, current: boolean): Promise<Whole | null> {
  const [row] = await tx<Array<{ a: string; b: string; names: string[]; played: string | null; kind: string }>>`
    SELECT a.label_en a, b.label_en b, c.class AS kind, played.name_en played,
      ARRAY(SELECT n.name_en FROM football_grid_criterion_players p
        JOIN football_grid_criterion_players q USING(judge_version_id,football_player_id)
        JOIN football_grid_judge_players n USING(judge_version_id,football_player_id)
        WHERE p.judge_version_id = v.id AND p.definition_id = x.definition_id AND q.definition_id = y.definition_id
        ORDER BY n.name_en,n.football_player_id) AS names
    FROM harness.report_complaints c JOIN game_reports g ON g.id = c.report_id
    JOIN football_grid_matches m ON m.match_id = g.context::uuid
    JOIN football_grid_boards f ON f.id = m.board_id AND f.release_id = m.content_release_id
    JOIN football_grid_criteria a ON a.id = f.row_criteria[g.round / 3 + 1]
    JOIN football_grid_criteria b ON b.id = f.column_criteria[g.round % 3 + 1]
    JOIN football_grid_judge_versions v ON CASE WHEN ${current} THEN v.status = 'active' ELSE v.id = m.judge_version_id END
    JOIN football_grid_criterion_bindings x ON x.judge_version_id=v.id AND x.criterion_id=a.id AND x.status='bound'
    JOIN football_grid_criterion_bindings y ON y.judge_version_id=v.id AND y.criterion_id=b.id AND y.status='bound'
    LEFT JOIN football_grid_attempts t ON t.match_id=m.match_id AND t.cell_index=g.round AND t.outcome='correct' AND t.admitted_at<=g.created_at
    LEFT JOIN football_grid_judge_players played ON played.judge_version_id=v.id AND played.football_player_id=t.resolved_player_id
    WHERE c.id=${r.report_complaint_id!} AND g.game='football-grid' AND g.round BETWEEN 0 AND 8
      AND f.id::text || ':' || g.round::text = ${r.item_id}`;
  if (!row?.a || !row.b || !row.names.length || (row.kind === 'wrong_answer_accepted' && !row.played)) return null;
  return { title: row.a + ' × ' + row.b, lines: [...(row.played ? ['Played here: ' + row.played] : []), ...row.names],
    rules: ['Each accepted footballer must meet both clues. Check the full list.'], sources: [] };
}

export async function checkItem(tx: Db, r: Target, current = false): Promise<Whole | null> {
  if (r.game === 'draft' && r.shelf === 'picks') {
    const { draftPick } = await import('../game-reports/game-reports.resolver.js');
    const [row] = await tx`SELECT state FROM room_matches WHERE id=${r.item_id.slice(0,36)}::uuid AND game='draft' AND status='completed'`;
    const pick = draftPick(row?.state, r.item_id.slice(37));
    return pick?.position && pick.club && pick.season ? { title: pick.name, lines: [pick.club, pick.season, 'Playing position: ' + pick.position], rules: ['Check this player, club, season and position. Ignore subjective ratings.'], sources: [] } : null;
  }
  return r.report_complaint_id && r.shelf === 'boards' ? square(tx, r, current) : readWhole(tx, r.game, r.shelf, r.item_id);
}

export async function closeFact(tx: Db, r: Target, out: boolean) {
  if (!r.report_complaint_id || !await stillReported(tx, r)) return;
  await tx`UPDATE harness.report_complaints SET closed_at=now(), closed_by='checkers' WHERE id=${r.report_complaint_id}`;
  await tx`UPDATE harness.report_items i SET state = CASE WHEN ${out} OR out_why IS NOT NULL THEN 'out' ELSE 'fine' END,
    said = ${out ? 'Both checkers agreed and HQ corrected the item.' : 'Both checkers verified the reported facts.'}, decided_at=now()
    WHERE game=${r.game} AND shelf=${r.shelf} AND item_id=${r.item_id} AND NOT EXISTS (
      SELECT 1 FROM harness.report_complaints c WHERE c.game=i.game AND c.shelf=i.shelf AND c.item_id=i.item_id AND c.closed_at IS NULL)`;
}

// Same append-only switch and inverse event as Football Grid admin. Never override a manual switch.
export async function quarantine(tx: Db, item: string): Promise<string | null> {
  const id = item.split(':')[0]!;
  const [row] = await tx`INSERT INTO football_grid_content_quarantines (release_id,board_id,action,reason,actor)
    SELECT b.release_id,b.id,'disable','Reported square confirmed wrong by both checkers','Report Reader'
    FROM football_grid_boards b JOIN football_grid_content_releases r ON r.id=b.release_id
    WHERE b.id=${id} AND r.status='published' AND NOT EXISTS
      (SELECT 1 FROM football_grid_content_quarantines q WHERE q.release_id=b.release_id AND (q.board_id=b.id OR q.board_id IS NULL))
      AND (SELECT count(*) FROM (SELECT 1 FROM football_grid_boards z WHERE z.release_id=b.release_id AND z.difficulty=b.difficulty AND z.theme=b.theme AND NOT EXISTS (SELECT 1 FROM football_grid_content_quarantines q WHERE q.board_id=z.id) LIMIT 31) s)>30 RETURNING id`;
  return row?.id ?? null;
}

export async function undoQuarantine(tx: Db, event: string, by: string) {
  const back = await tx`INSERT INTO football_grid_content_quarantines (release_id,board_id,action,reason,actor)
    SELECT q.release_id,q.board_id,'enable','Undo reported square quarantine',${by}
    FROM football_grid_content_quarantines q WHERE q.id=${event} AND q.action='disable' AND q.actor='Report Reader'
    AND NOT EXISTS (SELECT 1 FROM football_grid_content_quarantines n WHERE n.release_id=q.release_id
      AND (n.board_id=q.board_id OR n.board_id IS NULL) AND n.id<>q.id) RETURNING id`;
  if (!back.length) throw new ConflictError('This board changed since the report.');
}

// Reports without a trustworthy picture ID share a game/day count, never a claim about one footballer.
export async function issueGroups(tx: Db) {
  if (!(await tx`SELECT 1 FROM harness.policies WHERE key='reports.groups' AND value='true'::jsonb`).length) return {};
  const groups = await tx`
    SELECT (coalesce(g.created_at,c.created_at) AT TIME ZONE 'Asia/Tbilisi')::date::text AS day, i.game, c.class AS kind,
      CASE WHEN c.class='picture_or_name' AND i.shelf='packs' THEN i.item_id WHEN c.class='picture_or_name' AND i.shelf='picks' THEN substr(i.item_id,38) END AS picture,
      count(DISTINCT coalesce(c.report_id,c.id))::int AS reports
    FROM harness.report_items i JOIN harness.report_complaints c USING(game,shelf,item_id)
    LEFT JOIN game_reports g ON g.id=c.report_id
    WHERE i.state='person' AND c.closed_at IS NULL AND c.class IN ('picture_or_name','app_fault')
    GROUP BY 1,2,3,4 ORDER BY 1 DESC,2,3,4 LIMIT 200`;
  // Answers the game never stored (rule:not-recorded), a fault of the app: how many a week, by game.
  const notRecorded = await tx`
    SELECT to_char(date_trunc('week', decided_at AT TIME ZONE 'Asia/Tbilisi'), 'YYYY-MM-DD') AS week, game, count(*)::int AS reports
      FROM harness.report_items WHERE state = 'bug' AND decided_by = 'rule:not-recorded' AND decided_at > now() - interval '60 days'
     GROUP BY 1, 2 ORDER BY 1 DESC, 2`;
  return { issueGroups: groups, notRecorded };
}
