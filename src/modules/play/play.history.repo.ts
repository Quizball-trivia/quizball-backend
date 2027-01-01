import type { TransactionSql } from 'postgres';
import { sql } from '../../db/index.js';
import { AUCTION_SEAT_COUNT } from '../auction/auction.constants.js';
import { AUCTION2_SEAT_COUNT } from '../auction/v2/auction2.constants.js';
import { roomEngineFor } from '../room/room.registry.js';
import { parseStoredAvatarCustomization } from '../users/avatar-customization.js';
import { HISTORY_GAMES, ROW_LIMIT, mergeSources, roomRow, type HistoryGame, type HistoryMode, type HistoryPlayer, type RoomRaw, type SoloRow, type SourceRead, type VersusRow } from './play.history.rules.js';

/**
 * One member's plays of one game, newest first, at most ROW_LIMIT per source and way to play. Every read starts from a
 * per-member index (the run tables' user_id, room_seats, duel_participants, match_players, guess_the_goal_sessions).
 */

const RUN_SOURCES = Object.values(HISTORY_GAMES).flatMap((g) => g.runs);
const PENALTY_ROOMS = Object.values(HISTORY_GAMES).filter((g) => g.penalties).flatMap((g) => g.rooms);
const NO_SCORE_ROOMS = Object.values(HISTORY_GAMES).filter((g) => g.roomScore === false).flatMap((g) => g.rooms);
const ALL_RUN_TABLES = [...new Set(RUN_SOURCES.map((r) => r.table))];
const NEEDED = ['user_id', 'score', 'done', 'completed_at'];

let presentRunColumns: Promise<Map<string, Set<string>>> | null = null;
/** The run tables this database has, with their columns (Draft's per-mode tables and stat columns vary). Read once. */
function runColumns(): Promise<Map<string, Set<string>>> {
  presentRunColumns ??= readOnly((tx) => tx<Array<{ table_name: string; column_name: string }>>`
    SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = ANY(${ALL_RUN_TABLES}::text[])`)
    .then((rows) => {
      const out = new Map<string, Set<string>>();
      for (const r of rows) out.set(r.table_name, (out.get(r.table_name) ?? new Set()).add(r.column_name));
      for (const [table, columns] of out) if (!NEEDED.every((c) => columns.has(c))) out.delete(table);
      return out;
    })
    .catch((error: unknown) => {
      presentRunColumns = null;
      throw error;
    });
  return presentRunColumns;
}
export const resetPlayHistoryRepoForTests = (): void => {
  presentRunColumns = null;
};

/** Read-only, bounded: a page read never holds a connection for long. */
async function readOnly<T>(fn: (tx: typeof sql) => Promise<T>): Promise<T> {
  return (await sql.begin('READ ONLY', async (raw: TransactionSql) => {
    const tx = raw as unknown as typeof sql;
    await tx.unsafe('SET LOCAL statement_timeout = 5000');
    return fn(tx);
  })) as T;
}

/**
 * The engine's word on whether a seat that left quit while the match was open (rank.outcome reads it the same way). A
 * friend-room adapter without the hook (Name Chain, Darts) still keeps the engine's own `quit` flags in its state.
 */
export function quitOf(game: string, version: number, state: unknown, seat: number | null): boolean | null {
  if (state == null || seat === null) return null;
  try {
    const engine = roomEngineFor(game, version);
    const own = (state as { quit?: unknown }).quit;
    const quit = engine?.forfeited ? engine.forfeited(state as never) : Array.isArray(own) ? (own as unknown[]) : null;
    if (quit) return typeof quit[seat] === 'boolean' ? (quit[seat] as boolean) : null;
    // Neither (Conexiones' friend room): an engine that ended on a seat's forfeit names it as the loser.
    const end = (state as { end?: { reason?: unknown; loser?: unknown } }).end;
    return end && (end.reason === 'forfeit' || end.reason === 'idle') ? end.loser === seat : null;
  } catch {
    return null;
  }
}

type RoomRead = Omit<RoomRaw, 'mode' | 'quit'> & { game: string; engineVersion: number; seat: number | null; seatUser: string; state: unknown };

/**
 * Whether Party Quiz player c finished ahead of mp (both of match m): the named winner first, the players still in
 * before those who dropped out, then buildStandings' order (more points, more right answers, quicker, lower seat).
 */
const PARTY_AHEAD = `(c.user_id IS NOT DISTINCT FROM m.winner_user_id, NOT COALESCE(m.state_payload->'droppedUserIds' ? c.user_id::text, false),
    COALESCE(c.total_points, 0), COALESCE(c.correct_answers, 0), -COALESCE(c.avg_time_ms, 2147483647), -c.seat)
  > (mp.user_id IS NOT DISTINCT FROM m.winner_user_id, NOT COALESCE(m.state_payload->'droppedUserIds' ? mp.user_id::text, false),
    COALESCE(mp.total_points, 0), COALESCE(mp.correct_answers, 0), -COALESCE(mp.avg_time_ms, 2147483647), -mp.seat)`;

const hidden = (u: string) => `(${u}.is_deleted = true OR ${u}.deleted_at IS NOT NULL OR ${u}.pending_deletion_at IS NOT NULL)`;

export interface VersusRead { rows: VersusRow[]; capped: HistoryMode[] }

export const playHistoryRepo = {
  async solo(userId: string, g: HistoryGame): Promise<SoloRow[]> {
    if (g.guessTheGoal) {
      // The main guess is the play: it is settled when made, even if the session is later abandoned on its bonus.
      return readOnly((tx) => tx<SoloRow[]>`
        SELECT s.guessed_at AS at, NULL::text AS day, (s.points + s.bonus_points)::int AS score, (CASE WHEN s.guess_correct THEN 1 ELSE 0 END)::int AS stat
        FROM guess_the_goal_sessions s
        WHERE s.user_id = ${userId} AND s.guessed_at IS NOT NULL AND s.guess_correct IS NOT NULL
        ORDER BY s.guessed_at DESC LIMIT ${ROW_LIMIT}`);
    }
    if (g.daily) {
      const type = g.daily;
      return readOnly(async (tx) => tx<SoloRow[]>`
        SELECT c.completed_at AS at, c.challenge_day::text AS day, c.score::int AS score, NULL::int AS stat
        FROM daily_challenge_completions c
        WHERE c.user_id = ${userId} AND c.challenge_type = ${type} AND c.completed_at IS NOT NULL AND c.score IS NOT NULL
          -- Opened and left without an answer: finished, but not played (as play time counts it).
          AND NOT EXISTS (SELECT 1 FROM daily_challenge_attempts a WHERE a.user_id = c.user_id AND a.challenge_type = c.challenge_type
            AND a.challenge_day = c.challenge_day AND a.state = 'finished' AND a.result->>'played' = 'false')
        ORDER BY c.completed_at DESC LIMIT ${ROW_LIMIT}`);
    }
    if (g.runs.length === 0) return [];
    const present = await runColumns();
    const sources = g.runs.filter((r) => present.has(r.table));
    if (sources.length === 0) return [];
    return readOnly(async (tx) => {
      // Table and column names come from HISTORY_GAMES only.
      const parts = sources.map((r) => {
        const columns = present.get(r.table)!;
        const day = columns.has('day') ? tx`r.day::text` : tx`NULL::text`;
        const column = columns.has(r.column) ? tx`r.${tx(r.column)}::int` : tx`NULL::int`;
        // Draft's free runs leave the column empty: the finished season in their state has the record.
        const stat = r.fromState === 'draftSeason' && columns.has('state')
          ? tx`COALESCE(${column}, (SELECT CASE WHEN s->>'w' ~ '^[0-9]+$' AND s->>'d' ~ '^[0-9]+$' AND s->>'l' ~ '^[0-9]+$'
              THEN (s->>'w')::int * 10000 + (s->>'d')::int * 100 + (s->>'l')::int END FROM (SELECT r.state->'result'->'season' AS s) season))`
          : column;
        return tx`
          (SELECT r.completed_at AS at, ${day} AS day, r.score::int AS score, ${stat} AS stat
           FROM ${tx(r.table)} r WHERE r.user_id = ${userId} AND r.done AND r.score IS NOT NULL AND r.completed_at IS NOT NULL
           ORDER BY r.completed_at DESC LIMIT ${ROW_LIMIT})`;
      });
      const union = parts.reduce((acc, part) => tx`${acc} UNION ALL ${part}`);
      return tx<SoloRow[]>`SELECT * FROM (${union}) runs ORDER BY at DESC LIMIT ${ROW_LIMIT}`;
    });
  },

  /**
   * Room games (online = the queue's, with their rated outcome; friends = the rest), duels (friends) and the legacy
   * match table's games (Tic Tac Toe by its own origin, Auction by the origin it stored). Each way to play is read and
   * capped on its own, so many queue matches never push friend matches out.
   */
  async versus(userId: string, g: HistoryGame): Promise<VersusRead> {
    if (g.rooms.length === 0 && g.duels.length === 0 && !g.legacy) return { rows: [], capped: [] };
    return readOnly(async (tx) => {
      const reads: Array<Promise<SourceRead>> = [];
      if (g.rooms.length > 0) {
        // Rated room matches played as a guest and claimed at sign-up are the member's too (a claimed guest's later seats
        // are unrated: not theirs). A room where two of the member's ids sat is no match.
        const claimed = await tx<Array<{ id: string }>>`SELECT guest_user_id::text AS id FROM rank_claims WHERE member_user_id = ${userId}`;
        const self = [userId, ...claimed.map((c) => c.id.toLowerCase())];
        for (const mode of ['online', 'friends'] as const) {
          const origin = mode === 'online' ? tx`rm.origin = 'queue'` : tx`rm.origin IS DISTINCT FROM 'queue'`;
          reads.push(tx<RoomRead[]>`
            SELECT rm.id::text AS id, rm.ended_at AS at, rm.status, rm.result->'standings' AS standings, ro.outcome AS rated,
              rs.user_id::text AS "seatUser", rs.place::int AS "seatPlace", rs.points AS "seatPoints", rs.seat::int AS seat,
              rm.game, rm.engine_version::int AS "engineVersion",
              (SELECT count(*)::int FROM room_seats x WHERE x.match_id = rm.id AND x.admitted) AS "seatCount",
              (SELECT count(*)::int FROM room_seats x WHERE x.match_id = rm.id AND x.admitted AND x.place = 1) AS "seatFirsts",
              -- Only a seat that left or did not win needs the engine's word on a forfeit (an unrated room: a rated one carries
              -- it). A seat can forfeit without leaving (Quiz Match's idle limit), or leave and still share its team's win.
              CASE WHEN ro.match_id IS NULL AND COALESCE((
                SELECT CASE WHEN e->>'withdrawn' = 'true' THEN 0 WHEN e->>'place' ~ '^[0-9]+$' THEN (e->>'place')::int END
                FROM jsonb_array_elements(CASE WHEN jsonb_typeof(rm.result->'standings') = 'array' THEN rm.result->'standings' ELSE '[]'::jsonb END) e
                WHERE e->>'userId' = rs.user_id::text LIMIT 1), rs.place, 0) <> 1 THEN rm.state END AS state
            FROM room_seats rs
            JOIN room_matches rm ON rm.id = rs.match_id
            LEFT JOIN rated_outcomes ro ON ro.source = 'room' AND ro.match_id = rm.id
            WHERE rs.user_id = ANY(${self}::uuid[]) AND rs.admitted AND rm.game = ANY(${[...g.rooms]}::text[]) AND ${origin}
              AND (rs.user_id = ${userId} OR ro.match_id IS NOT NULL)
              AND NOT EXISTS (SELECT 1 FROM room_seats o WHERE o.match_id = rm.id AND o.admitted AND o.seat <> rs.seat AND o.user_id = ANY(${self}::uuid[]))
              AND rm.ended_at IS NOT NULL AND rm.partner_pool IS NULL
              -- A cancelled room counts only when the rank settled it (a forfeit after the start); a no-contest is no play.
              AND (rm.status = 'completed' OR (rm.status = 'cancelled' AND ro.match_id IS NOT NULL))
              AND (ro.match_id IS NULL OR ro.outcome->>'kind' = 'result')
            ORDER BY rm.ended_at DESC LIMIT ${ROW_LIMIT}`
            .then((raws) => ({
              mode,
              full: raws.length >= ROW_LIMIT,
              rows: raws.flatMap(({ game, engineVersion, seat, seatUser, state, ...r }) => {
                const row = roomRow({ ...r, mode, quit: quitOf(game, engineVersion, state, seat) }, seatUser, g);
                return row ? [g.roomScore === false ? { ...row, points: null } : row] : [];
              }),
            })));
        }
      }
      if (g.duels.length > 0) {
        reads.push(tx<VersusRow[]>`
          SELECT dm.id::text AS id, 'friends' AS mode, dm.ended_at AS at,
            CASE WHEN dp.outcome IN ('win', 'loss', 'draw') THEN dp.outcome END AS outcome,
            COALESCE(dm.result->>'leftSeat' ~ '^[0-9]+$' AND (dm.result->>'leftSeat')::int = dp.seat, false) AS "walkedOut",
            CASE dp.outcome WHEN 'win' THEN 1 WHEN 'draw' THEN 1 WHEN 'loss' THEN 2 END AS place,
            2 AS seats, dp.score AS points,
            (SELECT o.user_id::text FROM duel_participants o WHERE o.match_id = dm.id AND o.seat <> dp.seat LIMIT 1) AS "opponentId"
          FROM duel_participants dp JOIN duel_matches dm ON dm.id = dp.match_id
          WHERE dp.user_id = ${userId} AND dm.status = 'completed' AND dm.game = ANY(${[...g.duels]}::text[]) AND dm.ended_at IS NOT NULL
          ORDER BY dm.ended_at DESC LIMIT ${ROW_LIMIT}`
          .then((rows) => ({ mode: 'friends' as const, full: rows.length >= ROW_LIMIT, rows })));
      }
      if (g.legacy === 'football_grid') {
        for (const mode of ['online', 'friends'] as const) {
          // Only the random queue is online; settlement treats every other origin (a public lobby too) as friends.
          const origin = mode === 'online' ? tx`fg.origin = 'random'` : tx`fg.origin IS DISTINCT FROM 'random'`;
          reads.push(tx<VersusRow[]>`
            SELECT m.id::text AS id, ${mode}::text AS mode, m.ended_at AS at,
              CASE WHEN won.by = mp.user_id THEN 'win' WHEN won.by IS NOT NULL THEN 'loss' ELSE 'draw' END AS outcome,
              (won.by IS NOT NULL AND won.by <> mp.user_id AND fg.status = 'forfeited') AS "walkedOut",
              CASE WHEN won.by IS NOT NULL AND won.by <> mp.user_id THEN 2 ELSE 1 END AS place,
              2 AS seats, NULL::int AS points,
              (SELECT o.user_id::text FROM match_players o WHERE o.match_id = m.id AND o.user_id <> mp.user_id ORDER BY o.seat LIMIT 1) AS "opponentId"
            FROM match_players mp
            JOIN matches m ON m.id = mp.match_id
            JOIN football_grid_matches fg ON fg.match_id = m.id
            LEFT JOIN football_grid_series s ON s.id = fg.series_id AND s.format <> 'single'
            CROSS JOIN LATERAL (SELECT CASE WHEN s.id IS NULL THEN m.winner_user_id ELSE s.winner_user_id END AS by) won
            WHERE mp.user_id = ${userId} AND m.status = 'completed' AND NOT m.is_dev AND m.partner_pool IS NULL AND m.game_variant = 'football_grid'
              AND m.ended_at IS NOT NULL AND ${origin}
              -- A series of boards is one match: its last board stands for it, once it is over.
              AND (s.id IS NULL OR (s.closed_at IS NOT NULL AND s.last_advanced_match_id = m.id))
              -- A match cancelled with no winner was not played by either side.
              AND NOT (won.by IS NULL AND fg.status = 'cancelled')
            ORDER BY m.ended_at DESC LIMIT ${ROW_LIMIT}`
            .then((rows) => ({ mode, full: rows.length >= ROW_LIMIT, rows })));
        }
      }
      if (g.legacy === 'auction') {
        for (const mode of ['online', 'friends'] as const) {
          // Both auction engines store their origin and rankings (rank, forfeited) from this change on. An older Auction 2
          // table smaller than the queue's could only be a lobby's; any other older match counts as the queue's (where
          // most were played).
          const lobby = tx`COALESCE(m.state_payload->>'origin' = 'lobby' OR (m.state_payload->>'origin' IS NULL AND m.state_payload->>'auctionVersion' = '2'
            AND jsonb_typeof(m.state_payload->'rankings') = 'array' AND jsonb_array_length(m.state_payload->'rankings') < ${AUCTION2_SEAT_COUNT}), false)`;
          const origin = mode === 'friends' ? lobby : tx`NOT ${lobby}`;
          reads.push(tx<VersusRow[]>`
            SELECT m.id::text AS id, ${mode}::text AS mode, m.ended_at AS at,
              CASE WHEN COALESCE(rk.rank, mp.placement) = 1 THEN 'win' WHEN COALESCE(rk.rank, mp.placement) IS NOT NULL THEN 'loss' END AS outcome,
              COALESCE(rk.forfeited, false) AS "walkedOut",
              COALESCE(rk.rank, mp.placement) AS place,
              -- A match without stored rankings is a legacy one: always a full table, whatever bot rows were cleaned up since.
              CASE WHEN jsonb_typeof(m.state_payload->'rankings') = 'array' THEN jsonb_array_length(m.state_payload->'rankings')
                ELSE GREATEST(${AUCTION_SEAT_COUNT}, (SELECT count(*)::int FROM match_players c WHERE c.match_id = m.id), COALESCE(rk.rank, mp.placement, 0)) END AS seats,
              NULL::int AS points,
              CASE WHEN jsonb_typeof(m.state_payload->'rankings') = 'array' AND jsonb_array_length(m.state_payload->'rankings') = 2
                THEN (SELECT o.user_id::text FROM match_players o WHERE o.match_id = m.id AND o.user_id <> mp.user_id LIMIT 1) END AS "opponentId"
            FROM match_players mp
            JOIN matches m ON m.id = mp.match_id
            LEFT JOIN LATERAL (
              SELECT CASE WHEN e->>'rank' ~ '^[0-9]+$' THEN (e->>'rank')::int END AS rank, (e->>'forfeited') = 'true' AS forfeited
              FROM jsonb_array_elements(CASE WHEN jsonb_typeof(m.state_payload->'rankings') = 'array' THEN m.state_payload->'rankings' ELSE '[]'::jsonb END) e
              WHERE e->>'userId' = mp.user_id::text LIMIT 1
            ) rk ON true
            WHERE mp.user_id = ${userId} AND m.status = 'completed' AND NOT m.is_dev AND m.partner_pool IS NULL AND m.mode = 'auction'
              AND m.ended_at IS NOT NULL AND ${origin}
            ORDER BY m.ended_at DESC LIMIT ${ROW_LIMIT}`
            .then((rows) => ({ mode, full: rows.length >= ROW_LIMIT, rows })));
        }
      }
      if (g.legacy === 'quiz_match') {
        for (const mode of ['online', 'friends'] as const) {
          const kind = mode === 'online' ? tx`m.mode = 'ranked'` : tx`m.mode = 'friendly' AND m.game_variant IN ('friendly_possession', 'friendly_party_quiz')`;
          reads.push(tx<VersusRow[]>`
            SELECT id, mode, at, outcome,
              COALESCE(outcome = 'loss' AND (dropped OR (NOT party AND method = 'forfeit')), false) AS "walkedOut",
              CASE WHEN party THEN place WHEN outcome = 'loss' THEN 2 WHEN outcome IS NOT NULL THEN 1 END AS place,
              seats, points, "opponentId"
            FROM (
              SELECT m.id::text AS id, ${mode}::text AS mode, m.ended_at AS at, party.is AS party, party.place,
                m.state_payload->>'winnerDecisionMethod' AS method,
                COALESCE(m.state_payload->'droppedUserIds' ? mp.user_id::text, false) AS dropped,
                -- The rank ledger keeps the settled result after a cleaned-up bot took the winner (and its own row) away.
                COALESCE(settled.result, CASE
                  WHEN m.winner_user_id = mp.user_id THEN 'win'
                  WHEN party.is THEN CASE WHEN m.winner_user_id IS NULL AND party.place = 1 THEN 'win' ELSE 'loss' END
                  WHEN m.winner_user_id IS NOT NULL THEN 'loss'
                  WHEN m.state_payload->>'winnerDecisionMethod' = 'draw' OR mp.placement = 1 THEN 'draw'
                  -- No winner, no draw: both forfeited, or the winner was a bot since cleaned up (which clears only its own wins).
                  WHEN m.state_payload->>'winnerDecisionMethod' = 'forfeit' OR party.n < 2 THEN 'loss'
                END) AS outcome,
                CASE WHEN party.is THEN party.n ELSE 2 END AS seats,
                CASE WHEN party.is THEN mp.total_points ELSE COALESCE(mp.goals, 0) + COALESCE(mp.penalty_goals, 0) END AS points,
                CASE WHEN NOT party.is OR party.n = 2 THEN (SELECT o.user_id::text FROM match_players o WHERE o.match_id = m.id AND o.user_id <> mp.user_id LIMIT 1) END AS "opponentId"
              FROM match_players mp
              JOIN matches m ON m.id = mp.match_id
              -- Party Quiz stores no places: rank as its final standings do (points, right answers, quicker, seat), after the
              -- winner it named (the last one left when the others dropped out) and with the dropouts last.
              CROSS JOIN LATERAL (
                SELECT m.game_variant = 'friendly_party_quiz' AS is, count(*)::int AS n,
                  (1 + count(*) FILTER (WHERE c.user_id <> mp.user_id AND ${tx.unsafe(PARTY_AHEAD)}))::int AS place
                FROM match_players c WHERE c.match_id = m.id
              ) party
              LEFT JOIN LATERAL (
                SELECT r.result FROM (
                  SELECT rc.result, 0 AS archived FROM ranked_rp_changes rc WHERE rc.match_id = m.id AND rc.user_id = mp.user_id
                  UNION ALL
                  SELECT ra.result, 1 FROM ranked_rp_changes_archive ra WHERE ra.match_id = m.id AND ra.user_id = mp.user_id
                ) r WHERE r.result IN ('win', 'loss', 'draw') ORDER BY r.archived LIMIT 1
              ) settled ON m.mode = 'ranked'
              WHERE mp.user_id = ${userId} AND m.status = 'completed' AND NOT m.is_dev AND m.partner_pool IS NULL AND m.ended_at IS NOT NULL AND ${kind}
              ORDER BY m.ended_at DESC LIMIT ${ROW_LIMIT}
            ) q
            ORDER BY at DESC`
            .then((rows) => ({ mode, full: rows.length >= ROW_LIMIT, rows })));
        }
      }
      const results = await Promise.all(reads);
      return mergeSources(results);
    });
  },

  /** The other players of the given plays (by match id), best place first; deleted accounts lose name and picture. */
  async opponents(userId: string, ids: readonly string[]): Promise<Map<string, HistoryPlayer[]>> {
    const out = new Map<string, HistoryPlayer[]>();
    if (ids.length === 0) return out;
    const rows = await readOnly((tx) => tx<Array<{ match_id: string; players: HistoryPlayer[] }>>`
      SELECT p.match_id, json_agg(json_build_object(
        'id', CASE WHEN ${tx.unsafe(hidden('u'))} THEN NULL ELSE u.id END,
        'name', CASE WHEN ${tx.unsafe(hidden('u'))} THEN NULL ELSE NULLIF(u.nickname, '') END,
        'deleted', ${tx.unsafe(hidden('u'))},
        'avatarUrl', CASE WHEN ${tx.unsafe(hidden('u'))} THEN NULL ELSE u.avatar_url END,
        'avatarCustomization', CASE WHEN ${tx.unsafe(hidden('u'))} THEN NULL ELSE u.avatar_customization END,
        'points', p.points, 'place', p.place
      ) ORDER BY p.place NULLS LAST, p.seat) AS players
      FROM (
        SELECT rs.match_id::text AS match_id, rs.user_id, rs.seat::int AS seat,
          COALESCE((SELECT CASE WHEN e->>'place' ~ '^[0-9]+$' THEN (e->>'place')::int END FROM jsonb_array_elements(CASE WHEN jsonb_typeof(rm.result->'standings') = 'array' THEN rm.result->'standings' ELSE '[]'::jsonb END) e WHERE e->>'userId' = rs.user_id::text LIMIT 1), rs.place) AS place,
          CASE WHEN rm.game = ANY(${NO_SCORE_ROOMS}::text[]) THEN NULL ELSE
          COALESCE((SELECT CASE WHEN e->>'points' ~ '^-?[0-9]+$' THEN (e->>'points')::int END FROM jsonb_array_elements(CASE WHEN jsonb_typeof(rm.result->'standings') = 'array' THEN rm.result->'standings' ELSE '[]'::jsonb END) e WHERE e->>'userId' = rs.user_id::text LIMIT 1), rs.points)
            + CASE WHEN rm.game = ANY(${PENALTY_ROOMS}::text[]) THEN COALESCE((SELECT CASE WHEN e->>'roundWins' ~ '^[0-9]+$' THEN (e->>'roundWins')::int END FROM jsonb_array_elements(CASE WHEN jsonb_typeof(rm.result->'standings') = 'array' THEN rm.result->'standings' ELSE '[]'::jsonb END) e WHERE e->>'userId' = rs.user_id::text LIMIT 1), 0) ELSE 0 END END AS points
        FROM room_seats rs JOIN room_matches rm ON rm.id = rs.match_id
        WHERE rs.match_id = ANY(${[...ids]}::uuid[]) AND rs.admitted AND rs.user_id <> ${userId}
          AND rs.user_id NOT IN (SELECT rc.guest_user_id FROM rank_claims rc WHERE rc.member_user_id = ${userId})
        UNION ALL
        SELECT dp.match_id::text, dp.user_id, dp.seat::int, CASE dp.outcome WHEN 'win' THEN 1 WHEN 'draw' THEN 1 WHEN 'loss' THEN 2 END, dp.score
        FROM duel_participants dp
        WHERE dp.match_id = ANY(${[...ids]}::uuid[]) AND dp.user_id <> ${userId}
        UNION ALL
        SELECT mp.match_id::text, mp.user_id, mp.seat::int,
          COALESCE(mp.placement, CASE WHEN m.game_variant = 'friendly_party_quiz' THEN (
            1 + (SELECT count(*) FROM match_players c WHERE c.match_id = mp.match_id AND c.user_id <> mp.user_id AND ${tx.unsafe(PARTY_AHEAD)}))::int END),
          CASE WHEN m.game_variant = 'friendly_party_quiz' THEN mp.total_points
            WHEN m.mode IN ('ranked', 'friendly') AND m.game_variant IS DISTINCT FROM 'football_grid' THEN COALESCE(mp.goals, 0) + COALESCE(mp.penalty_goals, 0) END
        FROM match_players mp JOIN matches m ON m.id = mp.match_id
        WHERE mp.match_id = ANY(${[...ids]}::uuid[]) AND mp.user_id <> ${userId}
      ) p
      JOIN users u ON u.id = p.user_id
      GROUP BY p.match_id`);
    for (const r of rows) out.set(r.match_id, r.players.map((p) => ({ ...p, avatarCustomization: parseStoredAvatarCustomization(p.avatarCustomization) })));
    return out;
  },
};
