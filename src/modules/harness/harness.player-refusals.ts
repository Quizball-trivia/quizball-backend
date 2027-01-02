import { sql } from '../../db/index.js';
import { keptText } from '../game-reports/game-reports.service.js';
import { TYPED_MAX } from '../game-reports/game-reports.schemas.js';
import { compact, normalizeAnswer } from '../name-reader/name-text.js';

// "They did not take Teo Varga": whether one of our games really refused that, where the player says it did. A reader's word is
// no proof, and what it made of the player's words goes nowhere: what is handed on is the refusal as our own records have it.

type Db = typeof sql;
/** As the reader of typed names folds a text, spaces aside. */
const fold = (text: string) => compact(normalizeAnswer(text));
const uuidOf = (text: string | undefined): string | null => (/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(text ?? '') ? text! : null);

interface Report { id: string; game: string; place: string; context: string; round: number | null; shelf: string | null; item_id: string | null; user_id: string | null; guest_id: string | null; day: string }
/** Daily Challenges in which a name is typed, as the log of refused answers calls them. */
const TYPED_DAILIES = ['career_path', 'football_logic', 'clues', 'countdown', 'missing_xi', 'pass_chain', 'card_detective'];
/** What a day is made of, and where in it the list, pair or round has its name. */
const DAYS: Readonly<Record<string, { table: string; game: string; column: string; boards: (content: unknown, round: number | null) => unknown }>> = {
  tenable: { table: 'tenable_days', game: 'tenable', column: 'list', boards: (c) => at(c, 'id') },
  darts501: { table: 'darts501_days', game: 'darts501', column: 'category', boards: (c) => at(c, 'id') },
  pistas: { table: 'pistas_days', game: 'pistas', column: 'rounds', boards: (c, round) => at(c, round, 'id') },
  ultimo: { table: 'ultimo_days', game: 'ultimo', column: 'categories', boards: (c, round) => at(c, round, 'id') },
  'grid-daily': { table: 'grid_daily_days', game: 'grid_daily', column: 'board', boards: (c, round) => (at(c, 'boardId') && round !== null ? `${String(at(c, 'boardId'))}#${round}` : null) },
  'name-chain': { table: 'name_chain_days', game: 'name_chain', column: 'chain', boards: (c) => at(c, 'release') },
  'shared-player': { table: 'shared_player_days', game: 'shared_player', column: 'pairs', boards: (c, round) => pairOf(at(c, 'pairs', round)) },
};
const at = (value: unknown, ...path: Array<string | number | null>): unknown => path.reduce<unknown>((v, key) => (key !== null && typeof v === 'object' && v !== null ? (v as Record<string | number, unknown>)[key] : undefined), value);
const pairOf = (pair: unknown): string | null => { const keys = [at(pair, 'a', 'key'), at(pair, 'b', 'key')]; return keys.every((k) => typeof k === 'string') ? (keys as string[]).sort().join('|') : null; };

/** The report's own content, as the log of refused answers names it. Empty: it cannot be told, so nothing was refused there that we know of. */
async function placeOf(tx: Db, r: Report): Promise<{ games: string[]; board: string } | null> {
  const board = (games: string[], value: unknown) => (typeof value === 'string' && value ? { games, board: value } : null);
  const [prefix, rest] = r.item_id?.includes(':') ? [r.item_id.slice(0, r.item_id.indexOf(':')), r.item_id.slice(r.item_id.indexOf(':') + 1)] : ['', ''];
  if (r.shelf === 'duel') return board([prefix], rest);
  if (r.shelf === 'types') return board(TYPED_DAILIES, r.item_id);
  if (r.shelf === 'spins') return board(['squad_spin'], r.item_id);
  if (r.shelf === 'sky') return board(['sky_shot'], r.item_id);
  if (r.shelf === 'room') {
    const [p] = await tx<Array<{ payload: unknown }>>`SELECT payload FROM room_pool WHERE game = ${prefix} AND item_id = ${rest}`;
    return p ? board([prefix], prefix === 'shared_player' ? pairOf(p.payload) : at(p.payload, 'id') ?? rest) : null;
  }
  const day = r.place === 'daily' && /^\d{4}-\d{2}-\d{2}$/.test(r.context) ? DAYS[r.game] : undefined;
  if (!day) return null;
  // Whoever had a country's own board that day has a run that says so.
  const runs = ({ 'grid-daily': 'grid_daily_runs', 'shared-player': 'shared_player_runs', tenable: 'tenable_runs' } as Record<string, string>)[r.game];
  const [own] = runs && (r.user_id || r.guest_id) ? await tx<Array<{ content: unknown }>>`
    SELECT d.content FROM ${tx(runs)} g JOIN daily_country_days d ON d.game = ${r.game} AND d.market = g.market AND d.day = g.day
     WHERE g.day = ${r.context}::date AND ${r.user_id ? tx`g.user_id = ${r.user_id}::uuid` : tx`g.guest_id = ${r.guest_id}::uuid`}` : [];
  // Played for Both keeps only the country's few pairs there; the others are the world's.
  const home = own && r.game === 'shared-player' ? (at(own.content, 'pairs') as Array<{ at: number; pair: unknown }>).find((p) => p.at === r.round)?.pair : undefined;
  if (home) return board([day.game], pairOf(home));
  // The world's day may have been changed since: then the old one stands beside the country's.
  const kept = own && at(own.content, 'beside');
  const [row] = own && r.game !== 'shared-player' ? [own] : kept ? [{ content: kept }] : await tx<Array<{ content: unknown }>>`SELECT ${tx(day.column)} AS content FROM ${tx(day.table)} WHERE day = ${r.context}::date`;
  return row ? board([day.game], day.boards(row.content, r.round)) : null;
}

/**
 * Played for Both: a complaint about one of the world's pairs of a country's day is filed under the world's day and place. When the
 * world's day is corrected afterwards, another pair stands there, and who had the country's day plays on with the old one. Of these
 * items that wait: the pair it was about.
 */
export async function pairsMovedOn(tx: Db): Promise<Map<string, string>> {
  const rows = await tx<Array<{ item: string; said: unknown; now: unknown }>>`
    WITH open AS MATERIALIZED (
      SELECT DISTINCT i.item_id AS item, g.round, g.context::date AS day, g.user_id, g.guest_id
        FROM harness.report_items i JOIN game_reports g ON g.game = i.game AND g.about = i.item_id AND g.shelf = i.shelf AND g.place = 'daily' AND g.kind <> 'answer_right'
       WHERE i.game = 'shared-player' AND i.shelf = 'days' AND i.state IN ('waiting', 'person') AND i.decided_by IS NULL
         -- (A pair of the country's own is an item of its own, and stands as it was.)
         AND i.item_id = g.context || ':' || g.round)
    SELECT DISTINCT o.item, d.content->'beside'->'pairs'->o.round AS said, w.pairs->'pairs'->o.round AS now
      FROM open o JOIN daily_country_days d ON d.game = 'shared-player' AND d.day = o.day AND d.content ? 'beside' JOIN shared_player_days w ON w.day = o.day
     WHERE EXISTS (SELECT 1 FROM shared_player_runs r WHERE r.day = o.day AND r.market = d.market AND r.user_id = o.user_id)
        OR EXISTS (SELECT 1 FROM shared_player_runs r WHERE r.day = o.day AND r.market = d.market AND r.guest_id = o.guest_id)`;
  const label = (pair: unknown, side: string) => String(at(pair, side, 'label', 'en') ?? at(pair, side, 'key'));
  return new Map(rows.filter((r) => pairOf(r.said) && pairOf(r.said) !== pairOf(r.now)).map((r) => [r.item, `${label(r.said, 'a')} and ${label(r.said, 'b')}`]));
}

/** Tic Tac Toe keeps every answer of a match: the reporter's own that were refused, and what was taken there from anybody. The match is asked for by its own type, or its index is of no use. */
export const attemptsOf = (tx: Db, match: string, round: number | null) => tx<Array<{ actor: string; typed: string; outcome: string }>>`
  SELECT actor_user_id AS actor, submitted_text AS typed, outcome FROM football_grid_attempts
   WHERE match_id = ${match}::uuid AND outcome IN ('wrong', 'ambiguous', 'correct') AND submitted_text IS NOT NULL AND (${round}::int IS NULL OR cell_index = ${round}::int)`;

/**
 * What was refused there, by our own records alone. In Tic Tac Toe: this player's own answers of that match that were refused, unless
 * the same name was taken there after all. Elsewhere: the log of refused answers for the same list, pair or round, on that Georgian day
 * or the one before. And what this very player reported there themselves, when the game was asked as that report came in. What other
 * players say was refused is no proof.
 */
export async function refusedThere(tx: Db, reportId: string): Promise<string[]> {
  const [r] = await tx<Report[]>`SELECT id, game, place, context, round, shelf, item_id, user_id, guest_id, (created_at AT TIME ZONE 'Asia/Tbilisi')::date::text AS day FROM game_reports WHERE id = ${reportId}::uuid AND context <> 'rating'`;
  if (!r) return [];
  const own = r.user_id || r.guest_id ? await tx<Array<{ typed: string }>>`
    SELECT typed FROM game_reports WHERE kind = 'answer_right' AND refusal_checked AND typed IS NOT NULL AND source_ref IS NULL AND game = ${r.game} AND context = ${r.context} AND round IS NOT DISTINCT FROM ${r.round}::int
       AND ${r.user_id ? tx`user_id = ${r.user_id}::uuid` : tx`guest_id = ${r.guest_id}::uuid`}` : [];
  if (r.game === 'football-grid') {
    const match = r.place === 'match' ? uuidOf(r.context) : null;
    if (!match) return [];
    const [me] = r.user_id ? [{ id: r.user_id }] : await tx<Array<{ id: string | null }>>`SELECT guest_user_id AS id FROM guest_journeys WHERE guest_id = ${r.guest_id}::uuid`;
    const tried = await attemptsOf(tx, match, r.round);
    const taken = new Set(tried.filter((t) => t.outcome === 'correct').map((t) => fold(t.typed)));
    return [...tried.filter((t) => t.outcome !== 'correct' && t.actor === me?.id), ...own].map((t) => t.typed).filter((t) => !taken.has(fold(t)));
  }
  const place = await placeOf(tx, r);
  const logged = place ? await tx<Array<{ typed: string }>>`
    WITH there AS (
      SELECT id, norm FROM content_gaps WHERE game = ANY(${place.games}::text[]) AND board_key = ${place.board} AND verdict <> 'reported'
      -- (A line-up keeps each of its places apart, and a Pass Chain each of its steps.)
      UNION ALL SELECT id, norm FROM content_gaps WHERE game = ANY(${place.games.filter((g) => g === 'missing_xi' || g === 'pass_chain')}::text[]) AND starts_with(board_key, ${`${place.board}#`}) AND verdict <> 'reported'),
    gaps AS (SELECT id, norm FROM there t WHERE EXISTS (SELECT 1 FROM content_gap_days d WHERE d.gap_id = t.id AND d.day BETWEEN ${r.day}::date - 1 AND ${r.day}::date))
    SELECT s.typed FROM gaps JOIN content_gap_samples s ON s.gap_id = gaps.id UNION SELECT norm FROM gaps ORDER BY 1` : [];
  return [...logged, ...own].map((t) => t.typed);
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
  // That check knows a square by the keys of its two clues, and a country's list by its id, not by their words.
  await tx`
    INSERT INTO game_reports (source_ref, game, place, context, round, shelf, item_id, content_version, kind, typed, subject, locale, platform, user_id, guest_id, created_at, stored_at)
    SELECT ${ref}, r.game, r.place, r.context, r.round, r.shelf, r.item_id, r.content_version, 'answer_right', ${typed},
           CASE WHEN r.shelf = 'boards' THEN (SELECT a.criterion_key || '|' || c.criterion_key FROM football_grid_boards b, football_grid_criteria a, football_grid_criteria c
             WHERE b.id = CASE WHEN split_part(r.item_id, ':', 1) ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN split_part(r.item_id, ':', 1)::uuid END AND a.id = b.row_criteria[split_part(r.item_id, ':', 2)::int / 3 + 1] AND c.id = b.column_criteria[split_part(r.item_id, ':', 2)::int % 3 + 1])
                WHEN r.game = 'tenable' AND r.shelf = 'days' AND r.item_id ~ '^\\d{4}-\\d{2}-\\d{2}:[a-z]{2,8}:' THEN (SELECT d.content->>'id' FROM daily_country_days d
                  WHERE d.game = 'tenable' AND d.market = split_part(r.item_id, ':', 2) AND d.day = split_part(r.item_id, ':', 1)::date AND d.content_version::text = r.content_version) ELSE r.subject END,
           r.locale, r.platform, r.user_id, r.guest_id, r.created_at, r.stored_at
      FROM game_reports r WHERE r.id = ${reportId}::uuid ON CONFLICT DO NOTHING`;
}
