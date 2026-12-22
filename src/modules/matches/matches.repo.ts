import { sql, type TransactionSql } from '../../db/index.js';
import type { Json } from '../../db/types.js';
import { withSpan } from '../../core/tracing.js';
import type { MatchRow } from './matches.types.js';
import type { RankedLobbyContext } from '../lobbies/lobbies.types.js';

export interface CreateMatchData {
  lobbyId: string | null;
  mode: 'friendly' | 'ranked' | 'auction';
  categoryAId: string;
  categoryBId: string | null;
  totalQuestions: number;
  statePayload?: unknown;
  gameVariant?: MatchRow['game_variant'];
  rankedContext?: RankedLobbyContext | null;
  isDev?: boolean;
  /** Partner ranked pool (e.g. 'freecroco-test'): partner provenance, settled by the partner path. */
  partnerPool?: string | null;
}

/**
 * Pure-data repo for the `matches` table.
 *
 * Sibling repos own the other match-* entities:
 *   match_players       → matchPlayersRepo
 *   match_questions     → matchQuestionsRepo
 *   match_answers       → matchAnswersRepo
 *   match_goal_events   → matchEventsRepo
 *
 * Cross-entity orchestration (party-quiz answer recording, goal event
 * + player totals atomicity, dev-match cleanup, match completion +
 * user-mode stats) lives in matchesService — that owns the sql.begin
 * transactions and drives the tx-aware primitives on each repo.
 */
export const matchesRepo = {
  async createMatch(data: CreateMatchData, tx?: TransactionSql): Promise<MatchRow> {
    const stateVariant = data.statePayload && typeof data.statePayload === 'object'
      ? (data.statePayload as { variant?: unknown }).variant
      : null;
    const gameVariant: MatchRow['game_variant'] = data.gameVariant
      ?? (data.mode === 'auction'
        ? 'auction'
        : data.mode === 'ranked'
          ? 'ranked_sim'
          : stateVariant === 'friendly_party_quiz'
            ? 'friendly_party_quiz'
            : stateVariant === 'football_grid'
              ? 'football_grid'
              : 'friendly_possession');
    const modeAndVariantAreCompatible = data.mode === 'auction'
      ? gameVariant === 'auction'
      : data.mode === 'ranked'
        ? gameVariant === 'ranked_sim'
        : gameVariant === 'friendly_possession'
          || gameVariant === 'friendly_party_quiz'
          || gameVariant === 'football_grid';
    if (!modeAndVariantAreCompatible) {
      throw new Error(`Match mode ${data.mode} is incompatible with game variant ${gameVariant}`);
    }
    // Accepts an optional transaction handle so callers that must commit the
    // match row atomically with a sibling write (e.g. the persistent-bot
    // reservation transfer) can pass their tx. Uses tx.unsafe inside a
    // transaction — postgres.js TransactionSql doesn't expose the tagged-template
    // call signature cleanly to TS (codebase precedent, see match-players.repo).
    if (tx) {
      const rows = await tx.unsafe<MatchRow[]>(
        `INSERT INTO matches (
          id, lobby_id, mode, game_variant, status, category_a_id, category_b_id, current_q_index, total_questions, state_payload, ranked_context, is_dev, started_at, partner_pool
        )
        VALUES (
          gen_random_uuid(), $1, $2, $3, 'active',
          $4, $5, 0, $6, $7::jsonb, $8::jsonb, $9, NOW(), $10
        )
        RETURNING *`,
        [
          data.lobbyId,
          data.mode,
          gameVariant,
          data.categoryAId,
          data.categoryBId,
          data.totalQuestions,
          // Pass the OBJECT, not JSON.stringify(...). postgres.js serialises a JS
          // object to a jsonb OBJECT for a $n::jsonb param; pre-stringifying it
          // makes the driver JSON-encode the text AGAIN, storing a jsonb STRING
          // scalar ("{\"...\"}") that asRecord()/parsePersistentBotModelPin() can
          // never read — which silently dropped every persistent bot onto the
          // ephemeral bridge (ranked_context was written only here, on the tx path).
          (data.statePayload ?? null) as Json,
          (data.rankedContext ?? null) as Json,
          data.isDev ?? false,
          data.partnerPool ?? null,
        ],
      );
      return rows[0];
    }
    const [row] = await sql<MatchRow[]>`
      INSERT INTO matches (
        id, lobby_id, mode, game_variant, status, category_a_id, category_b_id, current_q_index, total_questions, state_payload, ranked_context, is_dev, started_at, partner_pool
      )
      VALUES (
        gen_random_uuid(), ${data.lobbyId}, ${data.mode}, ${gameVariant}, 'active',
        ${data.categoryAId}, ${data.categoryBId}, 0, ${data.totalQuestions},
        ${sql.json(data.statePayload as Json ?? null)},
        ${sql.json((data.rankedContext ?? null) as Json)},
        ${data.isDev ?? false},
        NOW(),
        ${data.partnerPool ?? null}
      )
      RETURNING *
    `;
    return row;
  },

  /**
   * Create the persistent `matches` row for an auction match. Auction is not a
   * quiz (no categories/questions) and already owns its match id (the Redis
   * state UUID), so this uses an explicit id, null category, and 0 questions —
   * unlike the quiz `createMatch` which generates an id and requires a category.
   */
  async createAuctionMatch(data: {
    id: string;
    statePayload?: unknown;
    /** For a match written after it was played (default: now). */
    startedAt?: Date;
  }, tx?: TransactionSql): Promise<MatchRow> {
    const [row] = await ((tx ?? sql) as typeof sql)<MatchRow[]>`
      INSERT INTO matches (
        id, lobby_id, mode, game_variant, status, category_a_id, category_b_id, current_q_index, total_questions, state_payload, ranked_context, is_dev, started_at
      )
      VALUES (
        ${data.id}, null, 'auction', 'auction', 'active',
        null, null, 0, 0,
        ${sql.json((data.statePayload ?? null) as Json)},
        null, false, COALESCE(${data.startedAt ?? null}::timestamptz, NOW())
      )
      ON CONFLICT (id) DO NOTHING
      RETURNING *
    `;
    return row;
  },

  /** Insert auction match_players with team value (total_points) + placement. */
  async insertAuctionMatchPlayers(
    matchId: string,
    players: Array<{ userId: string; seat: number; totalPoints: number; placement: number }>,
    tx?: TransactionSql,
  ): Promise<void> {
    if (players.length === 0) return;
    const rows = players.map((p) => [matchId, p.userId, p.seat, p.totalPoints, p.placement]);
    await ((tx ?? sql) as typeof sql)`
      INSERT INTO match_players (match_id, user_id, seat, total_points, placement)
      VALUES ${sql(rows)}
      ON CONFLICT (match_id, user_id) DO UPDATE SET
        total_points = EXCLUDED.total_points,
        placement = EXCLUDED.placement
    `;
  },

  /**
   * Add coins to a user's wallet (auction match participation/win reward).
   * Callers must gate this on a once-per-match guard (the createAuctionMatch
   * "newly created" result) so a re-finish never double-pays.
   */
  async addCoins(userId: string, coins: number): Promise<void> {
    if (coins <= 0) return;
    await sql`
      UPDATE users
      SET coins = coins + ${coins}, updated_at = NOW()
      WHERE id = ${userId}
    `;
  },

  /**
   * Add Auction Points to a user (queue auction placement reward). AP only ever
   * increases — there is no loss case — and drives the auction leaderboard.
   * Same guard contract as addCoins: callers must gate on the createAuctionMatch
   * "newly created" result so a re-finish never double-awards.
   */
  async addAuctionPoints(userId: string, points: number): Promise<void> {
    if (points <= 0) return;
    await sql`
      UPDATE users
      SET auction_points = auction_points + ${points}, updated_at = NOW()
      WHERE id = ${userId}
    `;
  },

  /**
   * Pays an Auction 2.0 table exactly once: `rewardsPaid` flips from false in the transaction that pays, and what was
   * paid stays on the row for whoever asks later. Null when it was already paid.
   */
  async payAuctionRewardsOnce<T>(matchId: string, pay: (tx: TransactionSql) => Promise<T>): Promise<T | null> {
    return sql.begin(async (raw) => {
      const tx = raw as unknown as typeof sql;
      const claimed = await tx`
        UPDATE matches SET state_payload = jsonb_set(state_payload, '{rewardsPaid}', 'true'::jsonb), updated_at = NOW()
        WHERE id = ${matchId} AND state_payload->>'rewardsPaid' = 'false'
        RETURNING id`;
      if (claimed.length === 0) return null;
      const payout = await pay(raw);
      await tx`UPDATE matches SET state_payload = state_payload || ${sql.json({ payout } as Json)} WHERE id = ${matchId}`;
      return payout;
    }) as Promise<T | null>;
  },

  async addAuctionPayout(tx: TransactionSql, userId: string, coins: number, points: number): Promise<void> {
    if (coins <= 0 && points <= 0) return;
    await (tx as unknown as typeof sql)`
      UPDATE users SET coins = coins + ${coins}, auction_points = auction_points + ${points}, updated_at = NOW()
      WHERE id = ${userId}`;
  },

  async setMatchCurrentIndex(matchId: string, qIndex: number): Promise<void> {
    await sql`
      UPDATE matches
      SET current_q_index = ${qIndex},
          updated_at = NOW()
      WHERE id = ${matchId} AND current_q_index < ${qIndex}
    `;
  },

  async setMatchStatePayload(
    matchId: string,
    statePayload: unknown,
    qIndex?: number
  ): Promise<void> {
    await withSpan('db.matches.set_state_payload', {
      'db.operation.name': 'update',
      'quizball.match_id': matchId,
      'quizball.q_index': qIndex ?? -1,
    }, async () => {
      const jsonPayload = sql.json(statePayload as Json ?? null);
      // Bump updated_at explicitly so the stale-match sweeper's "no activity"
      // signal is correct even if the trg_matches_set_updated_at trigger has not
      // been applied yet (migration lag). The trigger is the durable source of
      // truth; this is belt-and-suspenders.
      if (qIndex === undefined) {
        await sql`
          UPDATE matches
          SET state_payload = ${jsonPayload},
              updated_at = NOW()
          WHERE id = ${matchId} AND status = 'active'
        `;
        return;
      }

      await sql`
        UPDATE matches
        SET state_payload = ${jsonPayload},
            current_q_index = GREATEST(current_q_index, ${qIndex}),
            updated_at = NOW()
        WHERE id = ${matchId} AND status = 'active'
      `;
    });
  },

  /**
   * Cheap per-round heartbeat (db-optimize.md #7): advances current_q_index
   * and refreshes updated_at WITHOUT rewriting the multi-KB state_payload
   * JSONB. Used for routine NORMAL_PLAY rounds where the full state is only
   * checkpointed at recovery-relevant boundaries (phase/half change, goals,
   * penalties, pause, completion). Keeps the stale-match sweeper's activity
   * signal and the reconnect/rebuild question index fresh.
   */
  async touchMatchRound(matchId: string, qIndex: number): Promise<void> {
    await withSpan('db.matches.touch_round', {
      'db.operation.name': 'update',
      'quizball.match_id': matchId,
      'quizball.q_index': qIndex,
    }, async () => {
      await sql`
        UPDATE matches
        SET current_q_index = GREATEST(current_q_index, ${qIndex}),
            updated_at = NOW()
        WHERE id = ${matchId}
      `;
    });
  },

  async setMatchCategoryB(matchId: string, categoryBId: string | null): Promise<void> {
    await sql`
      UPDATE matches
      SET category_b_id = ${categoryBId},
          updated_at = NOW()
      WHERE id = ${matchId}
    `;
  },

  /**
   * Atomically flip a match to "completed" and return the metadata the
   * service needs to make downstream stat decisions. Returns `null` if
   * the row was already in a terminal state — idempotency-safe so
   * concurrent callers can't double-complete the same match.
   *
   * Service layer drives the transaction; this just executes the write.
   */
  /**
   * @param endedAt  Optional backdated completion timestamp. Defaults to NOW()
   *   so the LIVE completion path is unchanged; ONLY the one-time persistent-bot
   *   burn-in writer passes an explicit historical value.
   */
  async markMatchCompleted(
    tx: TransactionSql,
    matchId: string,
    winnerId: string | null,
    endedAt?: Date,
  ): Promise<Pick<MatchRow, 'id' | 'mode' | 'ended_at' | 'is_dev' | 'game_variant' | 'partner_pool'> | null> {
    // tx.unsafe pattern matches other tx-aware repos in this codebase
    // (TransactionSql doesn't expose the tagged-template call signature
    // cleanly to TS).
    const rows = await tx.unsafe<Pick<MatchRow, 'id' | 'mode' | 'ended_at' | 'is_dev' | 'game_variant' | 'partner_pool'>[]>(
      `
      UPDATE matches
      SET status = 'completed', winner_user_id = $2, ended_at = COALESCE($3::timestamptz, NOW())
      WHERE id = $1 AND status = 'active'
      RETURNING id, mode, ended_at, is_dev, game_variant, partner_pool
      `,
      [matchId, winnerId, endedAt ?? null],
    );
    return rows[0] ?? null;
  },

  /**
   * Multi-row upsert into user_mode_match_stats. Service pre-computes
   * wins/losses/draws — repo just writes what it's given.
   *
   * Uses tx.unsafe with a dynamically-built placeholder string because
   * postgres.js's TransactionSql type doesn't expose the helper-call
   * form (`tx(rows)`) for variable VALUES clauses — only tagged
   * templates. Parameters are still bound positionally, so this is
   * injection-safe; the only "unsafe" bit is the dynamically-sized
   * placeholder list itself (no user data in the SQL string).
   */
  async recordUserModeStats(
    tx: TransactionSql,
    rows: Array<{
      userId: string;
      mode: 'friendly' | 'ranked';
      wins: 0 | 1;
      losses: 0 | 1;
      draws: 0 | 1;
      lastMatchAt: string | null;
    }>,
  ): Promise<void> {
    if (rows.length === 0) return;
    const params: (string | number | null)[] = [];
    const placeholders: string[] = [];
    // One order for every match, so two that share players and end together cannot lock each other out.
    [...rows].sort((a, b) => (a.userId < b.userId ? -1 : 1)).forEach((r, i) => {
      const off = i * 6;
      placeholders.push(
        `($${off + 1}, $${off + 2}, 1, $${off + 3}, $${off + 4}, $${off + 5}, $${off + 6}, NOW())`,
      );
      params.push(r.userId, r.mode, r.wins, r.losses, r.draws, r.lastMatchAt);
    });
    await tx.unsafe(
      `
      INSERT INTO user_mode_match_stats (
        user_id, mode, games_played, wins, losses, draws, last_match_at, updated_at
      )
      VALUES ${placeholders.join(', ')}
      ON CONFLICT (user_id, mode) DO UPDATE SET
        games_played = user_mode_match_stats.games_played + 1,
        wins = user_mode_match_stats.wins + EXCLUDED.wins,
        losses = user_mode_match_stats.losses + EXCLUDED.losses,
        draws = user_mode_match_stats.draws + EXCLUDED.draws,
        last_match_at = COALESCE(
          GREATEST(user_mode_match_stats.last_match_at, EXCLUDED.last_match_at),
          EXCLUDED.last_match_at,
          user_mode_match_stats.last_match_at
        ),
        updated_at = NOW()
      `,
      params,
    );
  },

  async getMatch(matchId: string): Promise<MatchRow | null> {
    const [row] = await sql<MatchRow[]>`
      SELECT * FROM matches WHERE id = ${matchId}
    `;
    return row ?? null;
  },

  async getActiveMatchForLobby(lobbyId: string): Promise<MatchRow | null> {
    const [row] = await sql<MatchRow[]>`
      SELECT * FROM matches
      WHERE lobby_id = ${lobbyId} AND status = 'active'
      ORDER BY started_at DESC
      LIMIT 1
    `;
    return row ?? null;
  },

  async getActiveMatchForUser(userId: string): Promise<MatchRow | null> {
    const [row] = await sql<MatchRow[]>`
      SELECT m.*
      FROM matches m
      JOIN match_players mp ON mp.match_id = m.id
      WHERE mp.user_id = ${userId} AND m.status = 'active'
      ORDER BY m.started_at DESC
      LIMIT 1
    `;
    return row ?? null;
  },

  async getActiveMatchesForUsers(userIds: string[]): Promise<Map<string, MatchRow>> {
    const uniqueUserIds = [...new Set(userIds)];
    if (uniqueUserIds.length === 0) return new Map();

    const rows = await sql<Array<MatchRow & { session_user_id: string }>>`
      SELECT DISTINCT ON (mp.user_id) mp.user_id AS session_user_id, m.*
      FROM match_players mp
      JOIN matches m ON m.id = mp.match_id
      WHERE mp.user_id = ANY(${sql.array(uniqueUserIds)}::uuid[])
        AND m.status = 'active'
      ORDER BY mp.user_id, m.started_at DESC
    `;
    return new Map(rows.map(({ session_user_id, ...match }) => [session_user_id, match as MatchRow]));
  },

  /**
   * Matches stuck in 'active' with no state write for `olderThanMs`. Used by the
   * stale-match sweeper to clean up orphans whose in-process grace/forfeit timer
   * was lost (e.g. a backend restart mid-grace). Grid uses its authoritative
   * football_grid_matches.updated_at (persisted on every state change); other
   * variants use matches.updated_at.
   */
  async listStaleActiveMatches(olderThanMs: number, limit: number): Promise<MatchRow[]> {
    return sql<MatchRow[]>`
      SELECT m.*
      FROM matches m
      LEFT JOIN football_grid_matches gm
        ON gm.match_id = m.id AND m.game_variant = 'football_grid'
      WHERE m.status = 'active'
        AND CASE
              WHEN m.game_variant = 'football_grid' THEN COALESCE(gm.updated_at, m.updated_at)
              ELSE m.updated_at
            END < NOW() - make_interval(secs => ${olderThanMs / 1000})
      ORDER BY CASE
                 WHEN m.game_variant = 'football_grid' THEN COALESCE(gm.updated_at, m.updated_at)
                 ELSE m.updated_at
               END ASC
      LIMIT ${limit}
    `;
  },

  async isActiveMatchStale(matchId: string, olderThanMs: number): Promise<boolean> {
    const [row] = await sql<{ stale: boolean }[]>`
      SELECT EXISTS (
        SELECT 1
          FROM matches m
          LEFT JOIN football_grid_matches gm
            ON gm.match_id = m.id AND m.game_variant = 'football_grid'
         WHERE m.id = ${matchId}
           AND m.status = 'active'
           AND CASE
                 WHEN m.game_variant = 'football_grid' THEN COALESCE(gm.updated_at, m.updated_at)
                 ELSE m.updated_at
               END < NOW() - make_interval(secs => ${olderThanMs / 1000})
      ) AS stale
    `;
    return row?.stale ?? false;
  },

  /**
   * True if the BEFORE-UPDATE trigger that maintains matches.updated_at exists.
   * The stale-match sweeper gates on this: without the trigger, updated_at is
   * only set at INSERT, so a live match would look stale and could be swept.
   */
  async hasUpdatedAtTrigger(): Promise<boolean> {
    const [row] = await sql<{ exists: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgname = 'trg_matches_set_updated_at'
          AND tgrelid = 'public.matches'::regclass
          AND NOT tgisinternal
      ) AS exists
    `;
    return row?.exists ?? false;
  },

  async abandonMatch(matchId: string, tx?: TransactionSql): Promise<boolean> {
    if (tx) {
      const rows = await tx.unsafe<{ id: string }[]>(
        `UPDATE matches SET status = 'abandoned', ended_at = NOW() WHERE id = $1 AND status = 'active' RETURNING id`,
        [matchId],
      );
      return rows.length > 0;
    }
    const rows = await sql<{ id: string }[]>`
      UPDATE matches
      SET status = 'abandoned', ended_at = NOW()
      WHERE id = ${matchId} AND status = 'active'
      RETURNING id
    `;
    return rows.length > 0;
  },
};
