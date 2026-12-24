import { sql } from '../../db/index.js';
import { ROOM_LOCALES } from '../room/room.types.js';
import type { Names } from './football-grid.languages.js';

/**
 * Reads for the Tic Tac Toe page in HQ. Boards, conditions and answers come from the active judge version (what players
 * are judged by), never from a release's own frozen answer rows.
 */

export interface HqGridVersion { id: string; activatedAt: string | null; players: number }
/** `members`: null when the row or column is not linked to the answers, so it has no list at all. */
export interface HqGridCriterion { id: string; key: string; family: string; label: string; labels: Names; definitionId: string | null; members: number | null }
export interface HqGridBoardRow {
  id: string; releaseId: string; theme: string; difficulty: string; inPool: boolean; daily: boolean; rows: string[]; columns: string[];
  status: string | null; metrics: { cellSizes?: number[]; implied?: Array<{ cell: number; why: 'rule' | 'measured' }>; dealable?: boolean; errors?: string[] } | null;
}
export interface HqGridRefusal { playerId: string; player: string; lacksId: string; lacks: string; withId: string; withLabel: string; times: number; people: number }
export interface HqGridShortName { typed: string; player: string; times: number }

/** Switches in force: the latest event of a board or release that has not expired (as the board picker reads them). */
export const SWITCHED_OFF = `
  SELECT release_id, board_id, reason FROM (
    SELECT DISTINCT ON (release_id, board_id) release_id, board_id, action, reason
      FROM football_grid_content_quarantines WHERE expires_at IS NULL OR expires_at > now()
     ORDER BY release_id, board_id, created_at DESC, id DESC
  ) latest WHERE action = 'disable'`;

/** A read over days of play, with a time limit of its own: the page goes without it rather than hold a connection. */
async function activityRead<T>(query: string, values: Array<string | number>, limit = '20s'): Promise<T[]> {
  return sql.begin('READ ONLY', async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = '${limit}'`);
    return tx.unsafe<Array<T & object>>(query, values);
  }) as unknown as Promise<T[]>;
}

export interface HqGridUpdate {
  label: string; at: string; active: boolean; nightly: boolean;
  /** Null when the version did not record the count. */
  players: number | null; facts: number | null; names: number | null; boards: number | null; blocked: number | null;
}
export interface HqGridNight {
  night: string; ranAt: string; status: 'updated' | 'nothing_new' | 'stopped' | 'failed'; note: string | null;
  rightTyped: number; rightInGame: number; rightBefore: number; rightAfter: number; playersAdded: number; factsAdded: number; waiting: number;
  /** What the night read: the football database's build date, nights of typed names. */
  sources: { footballDb?: string; typedNights?: number; freshPlayers?: number } | null;
}

/** One run of an answers update. Numbers are null when not measured; after/lost/skipped only when `compared`. */
export interface HqGridRun {
  id: string; night: string; ranAt: string; kind: 'nightly' | 'sweep'; status: 'updated' | 'nothing_new' | 'stopped' | 'failed';
  baseLabel: string | null; candidateLabel: string | null; compared: boolean;
  rightTyped: number | null; rightInGame: number | null; rightBefore: number | null; rightAfter: number | null; lost: number | null; skipped: number | null;
  playersAdded: number; factsAdded: number; waiting: number | null; typedNights: number | null; footballDb: string | null; note: string | null;
}
export interface HqGridInUse {
  id: string; label: string; activatedAt: string | null;
  players: number | null; facts: number | null; names: number | null;
  boards: { certified: number | null; pointless: number | null; rejected: number | null; unbound: number | null };
  rollout: { online: number; solo: number; daily: number } | null;
}
/** Stored facts of a version by kind of condition and by kind of proof. Each breakdown adds up to `total`. */
export interface HqGridMakeup { total: number; families: Record<string, number>; proofs: { release: number; records: number; twin: number; other: number } }
/**
 * Names checked in games in the last days. `byModel`: the AI model gave a reading; `byCareer`: a checked career record
 * decided; `bySheet`: the AI read a stored career page; `cached`: an earlier decision reused. Pending, timed out and unavailable checks had no decision.
 * `accepted` are yes decisions, not finished moves; review counts cover the model's yes readings that were accepted, as they stand now.
 */
export interface HqGridLiveChecks {
  days: number; total: number; accepted: number; refused: number; unsure: number; pending: number; timeout: number; unavailable: number;
  byModel: number; byCareer: number; bySheet: number; cached: number; searched: number; ranked: number;
  modelYes: number; awaitingReview: number; confirmed: number; overturned: number;
}

const RUN_COLUMNS = `id, night::text AS night, to_json(ran_at) #>> '{}' AS "ranAt", kind, status, base_label AS "baseLabel",
  candidate_label AS "candidateLabel", compared, right_typed AS "rightTyped", right_in_game AS "rightInGame", right_before AS "rightBefore",
  right_after AS "rightAfter", lost, skipped, players_added AS "playersAdded", facts_added AS "factsAdded", waiting,
  typed_nights AS "typedNights", football_db::text AS "footballDb", note`;

export const footballGridHqRepo = {
  async version(): Promise<HqGridVersion | null> {
    const [row] = await sql<Array<{ id: string; activated_at: Date | null; players: number }>>`
      SELECT v.id, v.activated_at, (SELECT count(*)::int FROM football_grid_judge_players p WHERE p.judge_version_id = v.id) AS players
        FROM football_grid_judge_versions v WHERE v.status = 'active'`;
    return row ? { id: row.id, activatedAt: row.activated_at?.toISOString() ?? null, players: row.players } : null;
  },

  /** The answers players were judged by, newest first, each with its size. */
  async updates(limit: number): Promise<HqGridUpdate[]> {
    return sql<HqGridUpdate[]>`
      SELECT label, to_json(activated_at) #>> '{}' AS at, status = 'active' AS active, label LIKE 'nightly-%' AS nightly,
             (counts->>'players')::int AS players, (counts->>'memberships')::int AS facts, (counts->>'aliases')::int AS names,
             (counts->>'boardsCertified')::int AS boards, (counts->>'boardsNotDealt')::int AS blocked
        FROM football_grid_judge_versions WHERE activated_at IS NOT NULL AND status <> 'revoked' ORDER BY activated_at DESC LIMIT ${limit}`;
  },

  async runs(limit: number): Promise<HqGridRun[]> {
    return sql.unsafe<HqGridRun[]>(`SELECT ${RUN_COLUMNS} FROM football_grid_answer_runs ORDER BY ran_at DESC LIMIT $1`, [limit]);
  },

  /**
   * The run that compared this set with the one before and switched it on this time: written in the switch's own
   * transaction, so it carries the same time. A set switched on again by hand (a rollback) has none.
   */
  async switchedOnBy(label: string): Promise<HqGridRun | null> {
    const [row] = await sql.unsafe<HqGridRun[]>(
      `SELECT ${RUN_COLUMNS} FROM football_grid_answer_runs r
        WHERE r.candidate_label = $1 AND r.status = 'updated' AND r.compared
          AND r.ran_at = (SELECT activated_at FROM football_grid_judge_versions WHERE label = $1)
        LIMIT 1`, [label]);
    return row ?? null;
  },

  /**
   * When the nightly update last ran, whatever it found; null when it never ran here. Before run records, only a night
   * that switched on a nightly set is surely the nightly update's (a big update writes the same kind of row), so on
   * such a server the newest night of any kind counts: a quiet morning is not reported as a missed one.
   */
  async lastNightly(): Promise<string | null> {
    const [row] = await sql<Array<{ at: string | null }>>`
      SELECT to_json(COALESCE(
        (SELECT max(ran_at) FROM football_grid_answer_runs WHERE kind = 'nightly'),
        (SELECT max(ran_at) FROM football_grid_answer_nights
          HAVING bool_or(status = 'updated' AND version_label LIKE 'nightly-%'))
      )) #>> '{}' AS at`;
    return row?.at ?? null;
  },

  async inUse(): Promise<HqGridInUse | null> {
    const [row] = await sql<Array<{ id: string; label: string; activated_at: Date | null; counts: Record<string, unknown>; online: number | null; solo: number | null; daily: number | null }>>`
      SELECT v.id, v.label, v.activated_at, v.counts, r.online_percent AS online, r.solo_percent AS solo, r.daily_percent AS daily
        FROM football_grid_judge_versions v LEFT JOIN football_grid_judge_rollout r ON r.id = 1
       WHERE v.status = 'active'`;
    if (!row) return null;
    const n = (key: string): number | null => (Number.isSafeInteger(row.counts[key]) ? row.counts[key] as number : null);
    return {
      id: row.id, label: row.label, activatedAt: row.activated_at?.toISOString() ?? null,
      players: n('players'), facts: n('memberships'), names: n('aliases'),
      boards: { certified: n('boardsCertified'), pointless: n('boardsNotDealt'), rejected: n('boardsRejected'), unbound: n('boardsUnbound') },
      rollout: row.online === null ? null : { online: row.online, solo: row.solo!, daily: row.daily! },
    };
  },

  /** Counted from the facts the version stores (after the builder's merges and folds), not from what went in. */
  async makeup(versionId: string): Promise<HqGridMakeup> {
    const rows = await activityRead<{ family: string; proof: string; n: number }>(
      `SELECT d.family, split_part(p.proof_ref, ':', 1) AS proof, count(*)::int AS n
         FROM football_grid_criterion_players p JOIN football_grid_criterion_definitions d ON d.id = p.definition_id
        WHERE p.judge_version_id = $1 GROUP BY 1, 2`,
      [versionId], '8s',
    );
    const makeup: HqGridMakeup = { total: 0, families: {}, proofs: { release: 0, records: 0, twin: 0, other: 0 } };
    for (const row of rows) {
      makeup.total += row.n;
      makeup.families[row.family] = (makeup.families[row.family] ?? 0) + row.n;
      const proof = row.proof === 'm' ? 'release' : row.proof === 'f' ? 'records' : row.proof === 'twin' ? 'twin' : 'other';
      makeup.proofs[proof] += row.n;
    }
    return makeup;
  },

  /** The AI check of names the answers did not hold, over the last days. Counts only. */
  async liveChecks(days: number): Promise<HqGridLiveChecks> {
    const [row] = await activityRead<HqGridLiveChecks>(
      `WITH c AS (
         SELECT *, CASE WHEN model = 'cache' THEN 'cache' WHEN model = 'career' AND check_details->>'decidedBy' = 'sheet' THEN 'sheet' WHEN model = 'career' THEN 'career' WHEN verdict IS NOT NULL THEN 'model' END AS by
           FROM football_grid_live_checks WHERE started_at > now() - make_interval(days => $1)
       )
       SELECT $1::int AS days, count(*)::int AS total,
              count(*) FILTER (WHERE outcome = 'accepted')::int AS accepted, count(*) FILTER (WHERE outcome = 'refused')::int AS refused,
              count(*) FILTER (WHERE outcome = 'unsure')::int AS unsure, count(*) FILTER (WHERE outcome = 'pending')::int AS pending,
              count(*) FILTER (WHERE outcome = 'timeout')::int AS timeout, count(*) FILTER (WHERE outcome = 'unavailable')::int AS unavailable,
              count(*) FILTER (WHERE by = 'model')::int AS "byModel", count(*) FILTER (WHERE by = 'career')::int AS "byCareer", count(*) FILTER (WHERE by = 'sheet')::int AS "bySheet",
              count(*) FILTER (WHERE by = 'cache')::int AS cached, count(*) FILTER (WHERE (by = 'model' AND searched) OR check_details @? '$.search.searches ? (@ > 0)')::int AS searched,
              count(*) FILTER (WHERE policy = 'ranked')::int AS ranked,
              count(*) FILTER (WHERE by IN ('model', 'sheet') AND verdict = 'yes' AND outcome = 'accepted')::int AS "modelYes",
              count(*) FILTER (WHERE by IN ('model', 'sheet') AND verdict = 'yes' AND outcome = 'accepted' AND review = 'pending')::int AS "awaitingReview",
              count(*) FILTER (WHERE by IN ('model', 'sheet') AND verdict = 'yes' AND outcome = 'accepted' AND review = 'confirmed')::int AS confirmed,
              count(*) FILTER (WHERE by IN ('model', 'sheet') AND verdict = 'yes' AND outcome = 'accepted' AND review = 'refused')::int AS overturned
         FROM c`,
      [days], '5s',
    );
    return row;
  },

  async nights(limit: number): Promise<HqGridNight[]> {
    return sql<HqGridNight[]>`
      SELECT night::text AS night, to_json(ran_at) #>> '{}' AS "ranAt", status, note, right_typed AS "rightTyped", right_in_game AS "rightInGame",
             right_before AS "rightBefore", right_after AS "rightAfter", players_added AS "playersAdded", facts_added AS "factsAdded", waiting, sources
        FROM football_grid_answer_nights ORDER BY night DESC LIMIT ${limit}`;
  },

  /** `today`: the daily game's day (its calendar, not the database clock). */
  async boards(versionId: string, today: string): Promise<HqGridBoardRow[]> {
    return sql.unsafe<HqGridBoardRow[]>(
      `WITH replaced AS (SELECT release_id FROM (${SWITCHED_OFF}) off WHERE off.board_id IS NULL)
       SELECT b.id, b.release_id AS "releaseId", b.theme, COALESCE(d.applied, b.difficulty) AS difficulty,
              b.release_id NOT IN (SELECT release_id FROM replaced) AS "inPool",
              -- Online games never get a board any daily day uses (as the board picker reads it).
              EXISTS (SELECT 1 FROM grid_daily_days g WHERE g.board->>'boardId' = b.id::text OR g.board->>'checksum' = b.canonical_checksum) AS daily,
              b.row_criteria AS rows, b.column_criteria AS columns, c.status, c.metrics
         FROM football_grid_boards b
         JOIN football_grid_content_releases r ON r.id = b.release_id AND r.status = 'published'
         LEFT JOIN football_grid_board_difficulty d ON d.board_id = b.id
         LEFT JOIN football_grid_board_certifications c ON c.judge_version_id = $1 AND c.board_id = b.id
        -- A release switched off as a whole was replaced by a newer one; a daily day can still hold one of its boards.
        WHERE b.release_id NOT IN (SELECT release_id FROM replaced)
           OR b.id IN (SELECT (board->>'boardId')::uuid FROM grid_daily_days WHERE day >= $2::date)
        ORDER BY b.theme, b.id`,
      [versionId, today],
    );
  },

  async criteria(versionId: string): Promise<HqGridCriterion[]> {
    return sql.unsafe<HqGridCriterion[]>(
      `WITH members AS (
         SELECT definition_id, count(*)::int AS n FROM football_grid_criterion_players WHERE judge_version_id = $1 GROUP BY 1
       )
       SELECT c.id, c.criterion_key AS key, c.family, c.label_en AS label,
              jsonb_build_object(${ROOM_LOCALES.map((locale) => `'${locale}', c.label_${locale}`).join(', ')}) AS labels, b.definition_id AS "definitionId",
              CASE WHEN b.definition_id IS NULL THEN NULL ELSE COALESCE(m.n, 0) END AS members
         FROM football_grid_criteria c
         JOIN football_grid_content_releases r ON r.id = c.release_id AND r.status = 'published'
         LEFT JOIN football_grid_criterion_bindings b ON b.judge_version_id = $1 AND b.criterion_id = c.id AND b.status = 'bound'
         LEFT JOIN members m ON m.definition_id = b.definition_id`,
      [versionId],
    );
  },

  async playerNames(versionId: string): Promise<Array<{ name: string; names: Names }>> {
    return sql<Array<{ name: string; names: Names }>>`
      SELECT p.name_en AS name, jsonb_build_object('ka', p.name_ka, 'ru', p.name_ru, 'el', p.name_el, 'ar', a.name_ar) AS names
        FROM football_grid_judge_players p LEFT JOIN football_grid_ar_names a ON a.football_player_id = p.football_player_id
       WHERE p.judge_version_id = ${versionId}`;
  },

  /** Boards switched off by hand, one by one. */
  async offBoards(): Promise<Array<{ boardId: string; reason: string }>> {
    return sql.unsafe<Array<{ boardId: string; reason: string }>>(
      `SELECT off.board_id AS "boardId", off.reason FROM (${SWITCHED_OFF}) off WHERE off.board_id IS NOT NULL`,
    );
  },

  /** Why one board is switched off now, or null: read fresh, as another server's copy of the page may be older. */
  async offBoard(boardId: string): Promise<string | null> {
    const [row] = await sql.unsafe<Array<{ reason: string }>>(`SELECT off.reason FROM (${SWITCHED_OFF}) off WHERE off.board_id = $1`, [boardId]);
    return row ? row.reason : null;
  },

  /** `reserved`: the seed script holds the day but has not published it, so players do not get it. */
  async days(today: string): Promise<Array<{ day: string; boardId: string | null; reserved: boolean; board: unknown; found: boolean }>> {
    // `found`: the board is there to load, in any release (the daily game reads a day's board by id, retired or not).
    return sql<Array<{ day: string; boardId: string | null; reserved: boolean; board: unknown; found: boolean }>>`
      SELECT day::text AS day, board->>'boardId' AS "boardId", board ? 'reserved' AS reserved, board,
             CASE WHEN board->>'boardId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                  THEN EXISTS (SELECT 1 FROM football_grid_boards b WHERE b.id = (board->>'boardId')::uuid) ELSE false END AS found
        FROM grid_daily_days WHERE day >= ${today}::date ORDER BY day`;
  },

  /**
   * Footballers who hold a condition nearly everyone of which also holds another one (a club and its league), but not
   * that other one: where our own data disagrees with itself. Pairs and shares are measured on the version.
   */
  async disagreements(versionId: string, share: number, minMembers: number): Promise<Array<{ playerId: string; player: string; hasId: string; lacksId: string }>> {
    return sql.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL statement_timeout = '30s'`);
      return tx.unsafe<Array<{ playerId: string; player: string; hasId: string; lacksId: string }>>(
        `WITH cp AS MATERIALIZED (
           SELECT p.definition_id, p.football_player_id, d.family FROM football_grid_criterion_players p
             JOIN football_grid_criterion_definitions d ON d.id = p.definition_id
            WHERE p.judge_version_id = $1 AND d.family IN ('club', 'league')
              AND EXISTS (SELECT 1 FROM football_grid_criterion_bindings b WHERE b.judge_version_id = $1 AND b.definition_id = p.definition_id)
         ), sizes AS (SELECT definition_id, count(*) AS n FROM cp GROUP BY 1
         ), pairs AS (
           SELECT a.definition_id AS has_id, b.definition_id AS lacks_id
             FROM cp a JOIN cp b ON b.football_player_id = a.football_player_id AND b.family = 'league'
             JOIN sizes s ON s.definition_id = a.definition_id
            WHERE a.family = 'club' AND s.n >= $3
            GROUP BY 1, 2, s.n HAVING count(*) >= $2::numeric * s.n
         )
         SELECT a.football_player_id AS "playerId", jp.name_en AS player, pairs.has_id AS "hasId", pairs.lacks_id AS "lacksId"
           FROM pairs JOIN cp a ON a.definition_id = pairs.has_id
           JOIN football_grid_judge_players jp ON jp.judge_version_id = $1 AND jp.football_player_id = a.football_player_id
          WHERE NOT EXISTS (SELECT 1 FROM cp x WHERE x.definition_id = pairs.lacks_id AND x.football_player_id = a.football_player_id)
          ORDER BY jp.rank_score DESC, jp.name_en LIMIT 2000`,
        [versionId, share, minMembers],
      );
    }) as Promise<Array<{ playerId: string; player: string; hasId: string; lacksId: string }>>;
  },

  /** Typed answers only, here and below: a wrong pick from four is our own decoy, not something a player wrote. */
  async answerCounts(days: number): Promise<Array<{ outcome: string; reason: string | null; n: number }>> {
    return activityRead(
      `SELECT a.outcome, a.resolution_diagnostics->>'reason' AS reason, count(*)::int AS n
         FROM football_grid_attempts a JOIN football_grid_matches m ON m.match_id = a.match_id
        WHERE a.resolved_at > now() - make_interval(days => $1) AND COALESCE(m.settings->>'answerMode', 'type') = 'type' GROUP BY 1, 2`,
      [days],
    );
  },

  /** Names we recognised and refused, by the one condition the footballer lacks. Judged again by the active version, so a refusal fixed since is gone. */
  async refusals(versionId: string, days: number): Promise<HqGridRefusal[]> {
    return activityRead<HqGridRefusal>(
      `WITH tries AS (
         SELECT (a.resolution_diagnostics->'candidatePlayerIds'->>0)::uuid AS player_id, a.actor_user_id, m.board_id, a.cell_index
           FROM football_grid_attempts a JOIN football_grid_matches m ON m.match_id = a.match_id
          WHERE a.resolved_at > now() - make_interval(days => $2) AND a.outcome = 'wrong'
            AND COALESCE(m.settings->>'answerMode', 'type') = 'type'
            AND a.resolution_diagnostics->>'reason' = 'recognized_not_in_cell'
            AND (a.resolution_diagnostics->>'candidateCount')::int = 1
       ), squares AS (
         SELECT t.*, rb.definition_id AS row_def, cb.definition_id AS col_def, rc.label_en AS row_label, cc.label_en AS col_label
           FROM tries t JOIN football_grid_boards b ON b.id = t.board_id
           JOIN football_grid_criteria rc ON rc.id = b.row_criteria[t.cell_index / 3 + 1]
           JOIN football_grid_criteria cc ON cc.id = b.column_criteria[t.cell_index % 3 + 1]
           JOIN football_grid_criterion_bindings rb ON rb.judge_version_id = $1 AND rb.criterion_id = rc.id AND rb.definition_id IS NOT NULL
           JOIN football_grid_criterion_bindings cb ON cb.judge_version_id = $1 AND cb.criterion_id = cc.id AND cb.definition_id IS NOT NULL
       ), held AS (
         SELECT s.*,
           EXISTS (SELECT 1 FROM football_grid_criterion_players p WHERE p.judge_version_id = $1 AND p.definition_id = s.row_def AND p.football_player_id = s.player_id) AS has_row,
           EXISTS (SELECT 1 FROM football_grid_criterion_players p WHERE p.judge_version_id = $1 AND p.definition_id = s.col_def AND p.football_player_id = s.player_id) AS has_col
         FROM squares s
       )
       SELECT h.player_id AS "playerId", jp.name_en AS player,
              CASE WHEN has_row THEN col_def ELSE row_def END AS "lacksId",
              min(CASE WHEN has_row THEN col_label ELSE row_label END) AS lacks,
              CASE WHEN has_row THEN row_def ELSE col_def END AS "withId",
              min(CASE WHEN has_row THEN row_label ELSE col_label END) AS "withLabel",
              count(*)::int AS times, count(DISTINCT actor_user_id)::int AS people
         FROM held h JOIN football_grid_judge_players jp ON jp.judge_version_id = $1 AND jp.football_player_id = h.player_id
        WHERE has_row <> has_col
        GROUP BY 1, 2, 3, 5 ORDER BY people DESC, times DESC, player LIMIT 2000`,
      [versionId, days],
    );
  },

  /** One-word names refused while a right answer of that square carries the word in his fuller name ("Nico" for Nico Vale). */
  async shortNames(versionId: string, days: number): Promise<HqGridShortName[]> {
    return activityRead<HqGridShortName>(
      `WITH tries AS (
         SELECT a.normalized_text AS typed, m.board_id, a.cell_index, count(*)::int AS n
           FROM football_grid_attempts a JOIN football_grid_matches m ON m.match_id = a.match_id
          WHERE a.resolved_at > now() - make_interval(days => $2) AND a.outcome = 'wrong'
            AND COALESCE(m.settings->>'answerMode', 'type') = 'type'
            AND a.resolution_diagnostics->>'reason' IN ('recognized_not_in_cell', 'no_matching_alias')
            AND a.normalized_text NOT LIKE '% %' AND length(a.normalized_text) >= 4
          GROUP BY 1, 2, 3
       ), squares AS (
         SELECT t.*, rb.definition_id AS row_def, cb.definition_id AS col_def
           FROM tries t JOIN football_grid_boards b ON b.id = t.board_id
           JOIN football_grid_criterion_bindings rb ON rb.judge_version_id = $1 AND rb.criterion_id = b.row_criteria[t.cell_index / 3 + 1]
           JOIN football_grid_criterion_bindings cb ON cb.judge_version_id = $1 AND cb.criterion_id = b.column_criteria[t.cell_index % 3 + 1]
       ), words AS MATERIALIZED (
         SELECT al.football_player_id, w.word FROM football_grid_judge_aliases al, unnest(string_to_array(al.normalized_alias, ' ')) AS w(word)
          WHERE al.judge_version_id = $1 AND al.normalized_alias LIKE '% %'
       ), named AS (
         SELECT DISTINCT t.typed, al.football_player_id
           FROM (SELECT DISTINCT typed FROM tries) t
           JOIN words al ON al.word = t.typed
          WHERE NOT EXISTS (SELECT 1 FROM football_grid_judge_aliases own WHERE own.judge_version_id = $1
                              AND own.football_player_id = al.football_player_id AND own.normalized_alias = t.typed AND own.acceptance_policy = 'exact')
       )
       SELECT s.typed, jp.name_en AS player, sum(s.n)::int AS times
         FROM squares s JOIN named n ON n.typed = s.typed
         JOIN football_grid_criterion_players r ON r.judge_version_id = $1 AND r.definition_id = s.row_def AND r.football_player_id = n.football_player_id
         JOIN football_grid_criterion_players c ON c.judge_version_id = $1 AND c.definition_id = s.col_def AND c.football_player_id = n.football_player_id
         JOIN football_grid_judge_players jp ON jp.judge_version_id = $1 AND jp.football_player_id = n.football_player_id
        GROUP BY 1, 2 ORDER BY times DESC, typed LIMIT 50`,
      [versionId, days],
    );
  },

  async definitionsHeld(versionId: string, playerId: string, definitionIds: string[]): Promise<Set<string>> {
    const rows = await sql<Array<{ definition_id: string }>>`
      SELECT definition_id FROM football_grid_criterion_players
       WHERE judge_version_id = ${versionId} AND football_player_id = ${playerId} AND definition_id = ANY(${definitionIds}::uuid[])`;
    return new Set(rows.map((row) => row.definition_id));
  },

  async playerName(versionId: string, playerId: string): Promise<string | null> {
    const [row] = await sql<Array<{ name_en: string }>>`
      SELECT name_en FROM football_grid_judge_players WHERE judge_version_id = ${versionId} AND football_player_id = ${playerId}`;
    return row?.name_en ?? null;
  },
};
