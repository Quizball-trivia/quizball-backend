import { sql } from '../../db/index.js';
import type {
  UserAchievementMetrics,
  UserAchievementRow,
} from './achievements.types.js';

interface AchievementMetricsRow {
  completed_matches: number;
  total_wins: number;
  party_quiz_wins: number;
  has_perfect_match: boolean;
  has_lightning_counter: boolean;
  has_clean_sheet: boolean;
}

export const achievementsRepo = {
  async listForUser(
    userId: string,
    executor: typeof sql = sql
  ): Promise<UserAchievementRow[]> {
    return executor<UserAchievementRow[]>`
      SELECT *
      FROM user_achievements
      WHERE user_id = ${userId}
      ORDER BY achievement_id ASC
    `;
  },

  async listUnlockedForMatch(matchId: string): Promise<UserAchievementRow[]> {
    return sql<UserAchievementRow[]>`
      SELECT *
      FROM user_achievements
      WHERE source_match_id = ${matchId}
      ORDER BY user_id ASC, achievement_id ASC
    `;
  },

  /**
   * @param params.occurredAt  Optional backdated timestamp for the created_at
   *   of a newly inserted progress row. Defaults to the column default (NOW())
   *   so the LIVE path is unchanged; ONLY the one-time persistent-bot burn-in
   *   writer passes an explicit historical value. `unlockedAt` already carries
   *   the (possibly backdated) unlock timestamp the service computed.
   */
  async upsertProgress(params: {
    userId: string;
    achievementId: string;
    progress: number;
    unlockedAt: string | null;
    sourceMatchId: string | null;
    occurredAt?: Date;
  }, executor: typeof sql = sql): Promise<UserAchievementRow> {
    const [row] = await executor<UserAchievementRow[]>`
      INSERT INTO user_achievements (
        user_id,
        achievement_id,
        progress,
        unlocked_at,
        source_match_id,
        created_at,
        updated_at
      )
      VALUES (
        ${params.userId},
        ${params.achievementId},
        ${params.progress},
        ${params.unlockedAt},
        ${params.sourceMatchId},
        COALESCE(${params.occurredAt ?? null}::timestamptz, NOW()),
        COALESCE(${params.occurredAt ?? null}::timestamptz, NOW())
      )
      ON CONFLICT (user_id, achievement_id)
      DO UPDATE SET
        -- An unlocked achievement keeps its progress against a stale concurrent evaluation (service rule:
        -- achievements.service evaluateForMatch); Winning Streak alone tracks the current streak.
        progress = CASE
          WHEN user_achievements.unlocked_at IS NOT NULL AND user_achievements.achievement_id <> 'winning_streak'
            THEN GREATEST(user_achievements.progress, EXCLUDED.progress)
          ELSE EXCLUDED.progress
        END,
        unlocked_at = COALESCE(user_achievements.unlocked_at, EXCLUDED.unlocked_at),
        source_match_id = COALESCE(user_achievements.source_match_id, EXCLUDED.source_match_id),
        -- Like the service, which writes only on a change: a stale write that changes nothing keeps the timestamp.
        updated_at = CASE
          WHEN (CASE WHEN user_achievements.unlocked_at IS NOT NULL AND user_achievements.achievement_id <> 'winning_streak'
                     THEN GREATEST(user_achievements.progress, EXCLUDED.progress) ELSE EXCLUDED.progress END)
               IS DISTINCT FROM user_achievements.progress
            OR (user_achievements.unlocked_at IS NULL AND EXCLUDED.unlocked_at IS NOT NULL)
            OR (user_achievements.source_match_id IS NULL AND EXCLUDED.source_match_id IS NOT NULL)
            THEN COALESCE(${params.occurredAt ?? null}::timestamptz, NOW())
          ELSE user_achievements.updated_at
        END
      RETURNING *
    `;

    return row;
  },

  async getMetricsForUser(
    userId: string,
    executor: typeof sql = sql
  ): Promise<UserAchievementMetrics> {
    const [row] = await executor<AchievementMetricsRow[]>`
      WITH user_matches AS (
        SELECT
          m.id,
          m.winner_user_id,
          m.total_questions,
          COALESCE(m.state_payload->>'variant', '') AS variant,
          -- Tic Tac Toe and Auction share this table with no questions (total_questions = 0) and no goals: a perfect
          -- match or a clean sheet only means something in a quiz match.
          COALESCE(m.game_variant, 'friendly_possession') IN ('friendly_possession', 'friendly_party_quiz', 'ranked_sim') AS quiz,
          mp.correct_answers,
          mp.goals AS self_goals,
          mp.penalty_goals AS self_penalty_goals
        FROM matches m
        JOIN match_players mp ON mp.match_id = m.id AND mp.user_id = ${userId}
        WHERE m.status = 'completed'
      )
      SELECT
        COUNT(*)::int AS completed_matches,
        COUNT(*) FILTER (WHERE winner_user_id = ${userId})::int AS total_wins,
        COUNT(*) FILTER (
          WHERE winner_user_id = ${userId}
            AND variant = 'friendly_party_quiz'
        )::int AS party_quiz_wins,
        COALESCE(bool_or(quiz AND total_questions > 0 AND correct_answers >= total_questions), false) AS has_perfect_match,
        EXISTS (
          SELECT 1
          FROM match_answers ma
          WHERE ma.user_id = ${userId}
            AND ma.is_correct = true
            AND ma.time_ms <= 2000
        ) AS has_lightning_counter,
        bool_or(
          winner_user_id = ${userId}
          AND quiz
          AND variant <> 'friendly_party_quiz'
          AND NOT EXISTS (
            SELECT 1
            FROM match_players mp_opp
            WHERE mp_opp.match_id = user_matches.id
              AND mp_opp.user_id <> ${userId}
              AND (mp_opp.goals > 0 OR mp_opp.penalty_goals > 0)
          )
        ) AS has_clean_sheet
      FROM user_matches
    `;

    // When running inside a caller-provided transaction, the streak helpers MUST
    // use the SAME executor (so they see this tx's uncommitted fixtures) AND run
    // sequentially (a single postgres.js tx connection can't run parallel queries).
    const usingTx = executor !== sql;
    let bestWinStreak: number;
    let currentWinStreak: number;
    if (usingTx) {
      bestWinStreak = await this.getBestWinStreak(userId, executor);
      currentWinStreak = await this.getCurrentWinStreak(userId, executor);
    } else {
      [bestWinStreak, currentWinStreak] = await Promise.all([
        this.getBestWinStreak(userId, executor),
        this.getCurrentWinStreak(userId, executor),
      ]);
    }

    return {
      completedMatches: row?.completed_matches ?? 0,
      totalWins: row?.total_wins ?? 0,
      partyQuizWins: row?.party_quiz_wins ?? 0,
      hasPerfectMatch: row?.has_perfect_match ?? false,
      hasLightningCounter: row?.has_lightning_counter ?? false,
      hasCleanSheet: row?.has_clean_sheet ?? false,
      currentWinStreak,
      bestWinStreak,
    };
  },

  async getCurrentWinStreak(userId: string, executor: typeof sql = sql): Promise<number> {
    const [row] = await executor<{ current_win_streak: number | null }[]>`
      SELECT current_win_streak
      FROM ranked_profiles
      WHERE user_id = ${userId}
    `;
    return Math.max(0, Number(row?.current_win_streak ?? 0));
  },

  async getBestWinStreak(userId: string, executor: typeof sql = sql): Promise<number> {
    const [row] = await executor<{ best_win_streak: number }[]>`
      SELECT COALESCE(MAX(streak_len), 0)::int AS best_win_streak
      FROM (
        SELECT COUNT(*) AS streak_len
        FROM (
          SELECT
            m.winner_user_id,
            -- A non-win starts a new streak group, EXCEPT a drawn shootout
            -- (no winner, decision 'draw'), which neither extends nor breaks it.
            -- Explicit branches + COALESCE: a NULL winner with a NULL/other
            -- decision must fall to ELSE (break), never to SQL unknown.
            SUM(CASE
                  WHEN m.winner_user_id = ${userId} THEN 0                                                   -- win
                  WHEN m.winner_user_id IS NULL
                   AND COALESCE(m.state_payload->>'winnerDecisionMethod', '') = 'draw' THEN 0          -- drawn shootout: neither
                  ELSE 1                                                                             -- any other non-win breaks it
                END)
              OVER (ORDER BY COALESCE(m.ended_at, m.started_at) ASC, m.id ASC) AS grp
          FROM matches m
          JOIN match_players mp ON mp.match_id = m.id AND mp.user_id = ${userId}
          WHERE m.status = 'completed'
        ) sub
        WHERE winner_user_id = ${userId}
        GROUP BY grp
      ) streaks
    `;
    return row?.best_win_streak ?? 0;
  },
};
