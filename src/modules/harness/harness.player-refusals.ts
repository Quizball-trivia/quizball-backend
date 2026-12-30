import { sql } from '../../db/index.js';
import { keptText } from '../game-reports/game-reports.service.js';
import { TYPED_MAX } from '../game-reports/game-reports.schemas.js';
import { compact, normalizeAnswer } from '../name-reader/name-text.js';

// "They did not take Teo Varga": whether one of our games really refused that, where the player says it did. A reader's word is
// no proof, and what it made of the player's words goes nowhere: what is handed on is the refusal as our own records have it.

type Db = typeof sql;
/** As the reader of typed names folds a text, spaces aside. */
const fold = (text: string) => compact(normalizeAnswer(text));

/** The report's own content, as the records of refused answers name it: their game, and their name of the list, pair, round or square. */
const PLACE = `
  SELECT 'football_grid' AS game, replace(r.item_id, ':', '#') AS board WHERE r.shelf = 'boards'
  UNION ALL SELECT split_part(r.item_id, ':', 1), substr(r.item_id, strpos(r.item_id, ':') + 1) WHERE r.shelf = 'duel'
  UNION ALL SELECT p.game, CASE WHEN p.game = 'shared_player' THEN least(p.payload #>> '{a,key}' COLLATE "C", p.payload #>> '{b,key}' COLLATE "C") || '|' || greatest(p.payload #>> '{a,key}' COLLATE "C", p.payload #>> '{b,key}' COLLATE "C") ELSE coalesce(p.payload ->> 'id', p.item_id) END
              FROM public.room_pool p WHERE r.shelf = 'room' AND p.game = split_part(r.item_id, ':', 1) AND p.item_id = substr(r.item_id, strpos(r.item_id, ':') + 1)
  UNION ALL SELECT g, r.item_id FROM unnest(ARRAY['career_path', 'football_logic', 'clues', 'countdown', 'missing_xi', 'pass_chain', 'card_detective']) AS g WHERE r.shelf = 'types'
  UNION ALL SELECT 'squad_spin', r.item_id WHERE r.shelf = 'spins'
  UNION ALL SELECT 'sky_shot', r.item_id WHERE r.shelf = 'sky'
  UNION ALL SELECT 'tenable', d.list ->> 'id' FROM public.tenable_days d WHERE r.place = 'daily' AND r.game = 'tenable' AND d.day::text = r.context
  UNION ALL SELECT 'darts501', d.category ->> 'id' FROM public.darts501_days d WHERE r.place = 'daily' AND r.game = 'darts501' AND d.day::text = r.context
  UNION ALL SELECT 'pistas', d.rounds -> r.round::int ->> 'id' FROM public.pistas_days d WHERE r.place = 'daily' AND r.game = 'pistas' AND d.day::text = r.context
  UNION ALL SELECT 'ultimo', d.categories -> r.round::int ->> 'id' FROM public.ultimo_days d WHERE r.place = 'daily' AND r.game = 'ultimo' AND d.day::text = r.context
  UNION ALL SELECT 'grid_daily', (d.board ->> 'boardId') || '#' || r.round FROM public.grid_daily_days d WHERE r.place = 'daily' AND r.game = 'grid-daily' AND d.day::text = r.context
  UNION ALL SELECT 'name_chain', d.chain ->> 'release' FROM public.name_chain_days d WHERE r.place = 'daily' AND r.game = 'name-chain' AND d.day::text = r.context
  UNION ALL SELECT 'shared_player', least(x.p #>> '{a,key}' COLLATE "C", x.p #>> '{b,key}' COLLATE "C") || '|' || greatest(x.p #>> '{a,key}' COLLATE "C", x.p #>> '{b,key}' COLLATE "C")
              FROM (SELECT d.pairs -> 'pairs' -> r.round::int AS p FROM public.shared_player_days d WHERE r.place = 'daily' AND r.game = 'shared-player' AND d.day::text = r.context) x`;

/**
 * What was refused there: the answers of that very match (Tic Tac Toe keeps them), what players reported as refused in it, which was
 * proved when it was filed, and what the log of refused answers has of the same list, pair or round on that Georgian day or the one before.
 */
export async function refusedThere(tx: Db, reportId: string): Promise<string[]> {
  const rows = await tx.unsafe<Array<{ typed: string }>>(`
    WITH r AS (SELECT * FROM public.game_reports WHERE id = $1::uuid AND context <> 'rating'),
    place AS (SELECT p.game, p.board FROM r CROSS JOIN LATERAL (${PLACE}) AS p WHERE p.board IS NOT NULL),
    -- (A line-up keeps each of its places apart, and a Pass Chain each of its steps.)
    there AS (SELECT g.id, g.norm FROM place p JOIN public.content_gaps g ON g.game = p.game AND g.board_key = p.board WHERE g.verdict <> 'reported'
      UNION ALL SELECT g.id, g.norm FROM place p JOIN public.content_gaps g ON p.game IN ('missing_xi', 'pass_chain') AND g.game = p.game AND starts_with(g.board_key, p.board || '#') WHERE g.verdict <> 'reported'),
    gaps AS (SELECT t.id, t.norm FROM r CROSS JOIN there t
      WHERE EXISTS (SELECT 1 FROM public.content_gap_days d WHERE d.gap_id = t.id AND d.day BETWEEN (r.created_at AT TIME ZONE 'Asia/Tbilisi')::date - 1 AND (r.created_at AT TIME ZONE 'Asia/Tbilisi')::date))
    SELECT DISTINCT typed FROM (
      SELECT a.submitted_text AS typed FROM r JOIN public.football_grid_attempts a ON r.game = 'football-grid' AND r.place = 'match' AND a.match_id::text = r.context
       WHERE a.outcome IN ('wrong', 'ambiguous') AND (r.round IS NULL OR a.cell_index = r.round)
      UNION ALL SELECT o.typed FROM r JOIN public.game_reports o ON o.kind = 'answer_right' AND o.game = r.game AND o.context = r.context AND (o.round IS NOT DISTINCT FROM r.round OR r.round IS NULL) AND coalesce(NOT starts_with(o.source_ref, 'words:'), true)
      UNION ALL SELECT s.typed FROM gaps JOIN public.content_gap_samples s ON s.gap_id = gaps.id
      UNION ALL SELECT gaps.norm FROM gaps) AS t
     WHERE typed IS NOT NULL ORDER BY typed`, [reportId]);
  return rows.map((r) => r.typed);
}

/** Pure: of what was refused there, the one the player means, as our records have it; null: none, or nothing we may hand on. */
export function meantRefusal(name: string, refused: readonly string[]): string | null {
  const wanted = fold(name);
  const same = wanted ? refused.filter((t) => fold(t) === wanted && t.trim().length <= TYPED_MAX && keptText(t, TYPED_MAX) !== null && !/\[(email|link|handle|number)\]/.test(keptText(t, TYPED_MAX)!)) : [];
  // As it was typed, with its capitals and accents, before the folded form the log counts by.
  return same.sort((a, b) => Number(b !== b.toLowerCase()) - Number(a !== a.toLowerCase()) || b.length - a.length)[0]?.trim() ?? null;
}

/** Under which name the copy of a report stands, for the k-th refused answer in it. */
export const passedAs = (reportId: string, k: number) => `words:${reportId}${k > 0 ? `:${k + 1}` : ''}`;

/** The report once more, as "My answer was right", with its own time, for the check that fetches those (playerReports.answers). Once each. */
export async function handOver(tx: Db, reportId: string, ref: string, typed: string): Promise<void> {
  // That check knows a square by the keys of its two clues, not by their words.
  await tx`
    INSERT INTO game_reports (source_ref, game, place, context, round, shelf, item_id, content_version, kind, typed, subject, locale, platform, user_id, guest_id, created_at, stored_at)
    SELECT ${ref}, r.game, r.place, r.context, r.round, r.shelf, r.item_id, r.content_version, 'answer_right', ${typed},
           CASE WHEN r.shelf = 'boards' THEN (SELECT a.criterion_key || '|' || c.criterion_key FROM football_grid_boards b, football_grid_criteria a, football_grid_criteria c
             WHERE b.id::text = split_part(r.item_id, ':', 1) AND a.id = b.row_criteria[split_part(r.item_id, ':', 2)::int / 3 + 1] AND c.id = b.column_criteria[split_part(r.item_id, ':', 2)::int % 3 + 1]) ELSE r.subject END,
           r.locale, r.platform, r.user_id, r.guest_id, r.created_at, r.stored_at
      FROM game_reports r WHERE r.id = ${reportId}::uuid ON CONFLICT DO NOTHING`;
}
