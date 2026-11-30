import type { Tx } from '../analytics-board.db.js';
import type { TileDef } from '../analytics-board.types.js';
import { addDays, georgiaToday, weekStart } from '../analytics-board.days.js';
import { dayStart, realIdentity, type Ctx } from '../analytics-board.sql.js';

/**
 * PostHog dashboards "Matches & Game Modes" (2057257) and "Quizball Overview" (1650458). Tile ids are the PostHog
 * insight ids; column names match the saved PostHog queries. A match is a row of `matches` (Ranked, Friendly incl.
 * Party Quiz, Auction, Football Grid) that completed, is not a dev match and had at least one real person in it;
 * it counts on the Georgia day it ended. Per-player figures count real people only, never bots.
 */

const MODE = `CASE WHEN m.game_variant = 'football_grid' THEN 'football_grid' ELSE m.mode END`;
const QUIZ = `('ranked_sim', 'friendly_possession', 'friendly_party_quiz')`;
const POSSESSION = `('ranked_sim', 'friendly_possession')`;
const SHOOTOUT = `coalesce((m.state_payload #>> '{penalty,kicksTaken,seat1}')::int, 0)
  + coalesce((m.state_payload #>> '{penalty,kicksTaken,seat2}')::int, 0) > 0`;

const DAILY_TYPES = [
  'moneyDrop', 'countdown', 'trueFalse', 'careerPath', 'imposter', 'highLow', 'fifaCards',
  'statSniper', 'missingXi', 'passChain', 'cardDetective', 'clues', 'footballLogic', 'putInOrder',
];
const DAILY_TYPE_COLS = DAILY_TYPES
  .map((t) => `count(c.person) FILTER (WHERE c.challenge_type = '${t}')::int AS "${t}"`).join(', ');

const FORFEITS = 'Counts every completed match, forfeits included (PostHog missed forfeits). Football Grid has its own column; PostHog only had it in the total.';
const SEVEN_DAYS = 'Last 7 days = today and the 6 Georgia days before it.';
const QUIZ_ONLY = 'Quiz matches only (Ranked, Friendly, Party Quiz): Auction and Grid have no quiz questions.';
const DAILY_GUESTS = 'Includes guests\' completions (counted once per guest, challenge and day).';

const last7 = () => addDays(georgiaToday(), -6);
const last31 = () => addDays(georgiaToday(), -30);
const sinceMay = () => '2026-05-01';

/** Completed real matches that ended on Georgia days [from, to]. */
export function realMatches(tx: Tx, ctx: Ctx, from: string, to: string) {
  // A match never runs for a day, so the started_at bound only lets the index narrow the scan.
  return tx`
    SELECT m.id, m.game_variant, m.started_at, m.ended_at, m.total_questions, m.winner_user_id, m.state_payload,
           (m.ended_at AT TIME ZONE 'Asia/Tbilisi')::date AS day, ${tx.unsafe(MODE)} AS mode
      FROM matches m
     WHERE NOT m.is_dev AND m.status = 'completed'
       AND m.started_at >= ${dayStart(tx, from)} - interval '1 day'
       AND m.ended_at >= ${dayStart(tx, from)} AND m.ended_at < ${dayStart(tx, to)} + interval '1 day'
       AND EXISTS (SELECT 1 FROM match_players mp JOIN users u ON u.id = mp.user_id
                    WHERE mp.match_id = m.id AND ${realIdentity(tx, 'u', ctx)})
  `;
}

/** One row per real person per completed real match ended on Georgia days [from, to]. */
function realPlayers(tx: Tx, ctx: Ctx, from: string, to: string) {
  return tx`
    SELECT m.id, m.game_variant, m.total_questions, mp.user_id, mp.correct_answers,
           -- A shared first place in Auction stores no winner; every seat placed 1st won.
           (m.winner_user_id IS NOT DISTINCT FROM mp.user_id OR (m.mode = 'auction' AND mp.placement = 1)) AS won, ${tx.unsafe(MODE)} AS mode
      FROM matches m
      JOIN match_players mp ON mp.match_id = m.id
      JOIN users u ON u.id = mp.user_id
     WHERE NOT m.is_dev AND m.status = 'completed' AND ${realIdentity(tx, 'u', ctx)}
       AND m.started_at >= ${dayStart(tx, from)} - interval '1 day'
       AND m.ended_at >= ${dayStart(tx, from)} AND m.ended_at < ${dayStart(tx, to)} + interval '1 day'
  `;
}

/**
 * Daily-challenge completions on Georgia days [from, to]: members' completions plus guests' (one row per guest,
 * challenge and day). person: u:<user id>, or g:<guest id> for a guest who never became a member.
 */
export function dailyCompletions(tx: Tx, ctx: Ctx, from: string, to: string) {
  return tx`
    SELECT (dc.completed_at AT TIME ZONE 'Asia/Tbilisi')::date AS day, dc.challenge_type, 'u:' || dc.user_id::text AS person
      FROM daily_challenge_completions dc
      JOIN users u ON u.id = dc.user_id
     WHERE ${realIdentity(tx, 'u', ctx)}
       AND dc.completed_at >= ${dayStart(tx, from)} AND dc.completed_at < ${dayStart(tx, to)} + interval '1 day'
    UNION ALL
    SELECT (g.created_at AT TIME ZONE 'Asia/Tbilisi')::date, g.challenge_type,
           CASE WHEN lu.id IS NOT NULL THEN 'u:' || lu.id::text ELSE 'g:' || g.guest_id::text END
      FROM guest_daily_completions g
      LEFT JOIN guest_journeys gj ON gj.guest_id = g.guest_id
      LEFT JOIN users lu ON lu.id = gj.linked_user_id AND NOT lu.is_guest
     WHERE g.created_at >= ${dayStart(tx, from)} AND g.created_at < ${dayStart(tx, to)} + interval '1 day'
       AND (lu.id IS NULL OR ${realIdentity(tx, 'lu', ctx)})
  `;
}

function avgMatchLength(tx: Tx, ctx: Ctx) {
  return tx`
    SELECT round(avg(extract(epoch FROM x.ended_at - x.started_at)))::int AS avg_match_length_sec
      FROM (${realMatches(tx, ctx, last31(), georgiaToday())}) x WHERE x.game_variant <> 'auction'`;
}

const LENGTH_NOTE = 'Seconds from kick-off to the end, per match. Auction is left out: the database does not store when an auction starts.';

export const matchesTiles: TileDef[] = [
  // ── Matches & Game Modes (2057257) ──
  {
    id: '11542041', // Matches per day by mode
    note: FORFEITS,
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH x AS (${realMatches(tx, ctx, f, t)})
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
               count(x.id) FILTER (WHERE x.mode = 'ranked')::int AS ranked,
               count(x.id) FILTER (WHERE x.mode = 'auction')::int AS auction,
               count(x.id) FILTER (WHERE x.mode = 'friendly')::int AS friendly,
               count(x.id) FILTER (WHERE x.mode = 'football_grid')::int AS football_grid,
               count(x.id)::int AS total
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d LEFT JOIN x ON x.day = d::date
         GROUP BY d ORDER BY d`;
    },
  },
  {
    id: '11542042', // Matches per month by mode
    note: FORFEITS,
    async run(tx, ctx) {
      return tx`
        WITH x AS (${realMatches(tx, ctx, sinceMay(), georgiaToday())})
        SELECT to_char(date_trunc('month', x.day), 'YYYY-MM-DD') AS month,
               count(*) FILTER (WHERE x.mode = 'ranked')::int AS ranked,
               count(*) FILTER (WHERE x.mode = 'auction')::int AS auction,
               count(*) FILTER (WHERE x.mode = 'friendly')::int AS friendly,
               count(*) FILTER (WHERE x.mode = 'football_grid')::int AS football_grid,
               count(*)::int AS total
          FROM x GROUP BY 1 ORDER BY 1`;
    },
  },
  {
    id: '11542043', // Matches by mode — today
    note: 'Counts every completed match, forfeits included (PostHog missed forfeits). Player participations count real people only.',
    async run(tx, ctx) {
      const t = georgiaToday();
      return tx`
        WITH p AS (${realPlayers(tx, ctx, t, t)})
        SELECT mode, count(DISTINCT id)::int AS matches, count(*)::int AS player_participations
          FROM p GROUP BY mode ORDER BY matches DESC, mode`;
    },
  },
  {
    id: '11542044', // Matches by mode — last 7 days
    note: `${SEVEN_DAYS} Counts every completed match, forfeits included (PostHog missed forfeits).`,
    async run(tx, ctx) {
      return tx`
        WITH x AS (${realMatches(tx, ctx, last7(), georgiaToday())})
        SELECT mode, count(*)::int AS matches,
               round(100.0 * count(*) / sum(count(*)) OVER (), 1)::float8 AS pct_of_all
          FROM x GROUP BY mode ORDER BY matches DESC, mode`;
    },
  },
  {
    id: '11542045', // Daily challenges completed per day by type
    note: `${DAILY_GUESTS} Newer challenge types have their own columns.`,
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH c AS (${dailyCompletions(tx, ctx, f, t)})
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day, ${tx.unsafe(DAILY_TYPE_COLS)}, count(c.person)::int AS total
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d LEFT JOIN c ON c.day = d::date
         GROUP BY d ORDER BY d`;
    },
  },
  {
    id: '11542047', // Daily challenges per month
    note: `${DAILY_GUESTS} Guest records are deleted 45 days after a guest's last visit, so guests read low in older months.`,
    async run(tx, ctx) {
      return tx`
        WITH c AS (${dailyCompletions(tx, ctx, sinceMay(), georgiaToday())})
        SELECT to_char(date_trunc('month', c.day), 'YYYY-MM-DD') AS month,
               count(*)::int AS completions, count(DISTINCT c.person)::int AS unique_players
          FROM c GROUP BY 1 ORDER BY 1`;
    },
  },
  {
    id: '11542048', // Friendly lobbies per day
    note: 'Friend rooms opened by real people (last 30 days; older closed rooms are purged). Rooms everyone left before playing are deleted, and Auction rooms do not record who joined, so joins read lower than PostHog\'s. A join is a second real person seen in the room or its match.',
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = addDays(t, -29);
      return tx`
        WITH l AS (
          SELECT l.id, l.host_user_id, (l.created_at AT TIME ZONE 'Asia/Tbilisi')::date AS day
            FROM lobbies l JOIN users h ON h.id = l.host_user_id
           WHERE l.mode = 'friendly' AND ${realIdentity(tx, 'h', ctx)}
             AND l.created_at >= ${dayStart(tx, f)} AND l.created_at < ${dayStart(tx, t)} + interval '1 day'
        ),
        j AS (
          SELECT l.day, l.id, x.user_id
            FROM l
            CROSS JOIN LATERAL (
              SELECT lm.user_id FROM lobby_members lm WHERE lm.lobby_id = l.id
              UNION
              SELECT mp.user_id FROM matches m JOIN match_players mp ON mp.match_id = m.id WHERE m.lobby_id = l.id
            ) x
            JOIN users u ON u.id = x.user_id
           WHERE x.user_id <> l.host_user_id AND ${realIdentity(tx, 'u', ctx)}
        ),
        per AS (
          SELECT l.day, count(*)::int AS created,
                 (SELECT count(DISTINCT j.id) FROM j WHERE j.day = l.day)::int AS joined,
                 (SELECT count(DISTINCT j.user_id) FROM j WHERE j.day = l.day)::int AS people
            FROM l GROUP BY l.day
        )
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
               coalesce(per.created, 0)::int AS lobbies_created,
               coalesce(per.joined, 0)::int AS lobbies_joined,
               coalesce(per.people, 0)::int AS people_joining
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d LEFT JOIN per ON per.day = d::date
         ORDER BY d`;
    },
  },

  // ── Quizball Overview (1650458); every tile covers today and the 30 Georgia days before it ──
  {
    id: '8967832', // Avg Match Length (sec)
    note: LENGTH_NOTE,
    run: avgMatchLength,
  },
  {
    id: '8967860', // Avg Match Length (sec) — big number
    note: LENGTH_NOTE,
    run: avgMatchLength,
  },
  {
    id: '8967839', // Avg Match Length Trend (sec), weekly
    note: LENGTH_NOTE,
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH x AS (SELECT * FROM (${realMatches(tx, ctx, f, t)}) r WHERE r.game_variant <> 'auction')
        SELECT to_char(w::date, 'YYYY-MM-DD') AS week_start,
               round(avg(extract(epoch FROM x.ended_at - x.started_at)))::int AS avg_match_length_sec
          FROM generate_series(${weekStart(f)}::date, ${weekStart(t)}::date, interval '7 days') w
          LEFT JOIN x ON date_trunc('week', x.day)::date = w::date
         GROUP BY w ORDER BY w`;
    },
  },
  {
    id: '8967841', // Avg Correct Answers per Match
    note: `${QUIZ_ONLY} Per player per match.`,
    async run(tx, ctx) {
      return tx`
        SELECT round(avg(p.correct_answers), 2)::float8 AS avg_correct_per_match
          FROM (${realPlayers(tx, ctx, last31(), georgiaToday())}) p WHERE p.game_variant IN ${tx.unsafe(QUIZ)}`;
    },
  },
  {
    id: '8967842', // Avg Wrong Answers per Match
    note: `${QUIZ_ONLY} Questions in the match minus correct answers, per player (unanswered counts as wrong). PostHog's version had no data.`,
    async run(tx, ctx) {
      return tx`
        SELECT round(avg(greatest(p.total_questions - p.correct_answers, 0)), 2)::float8 AS avg_wrong_per_match
          FROM (${realPlayers(tx, ctx, last31(), georgiaToday())}) p WHERE p.game_variant IN ${tx.unsafe(QUIZ)}`;
    },
  },
  {
    id: '8967849', // Avg Questions Answered per Match
    note: `${QUIZ_ONLY} Regular questions in the match, per player; penalty questions are not included. PostHog's version had no data.`,
    async run(tx, ctx) {
      return tx`
        SELECT round(avg(p.total_questions), 2)::float8 AS avg_questions_per_match
          FROM (${realPlayers(tx, ctx, last31(), georgiaToday())}) p WHERE p.game_variant IN ${tx.unsafe(QUIZ)}`;
    },
  },
  {
    id: '8967846', // Avg Match Accuracy (%)
    note: `${QUIZ_ONLY} Correct answers ÷ questions in the match, averaged over players and matches (PostHog's formula).`,
    async run(tx, ctx) {
      return tx`
        SELECT round(avg(100.0 * p.correct_answers / p.total_questions), 1)::float8 AS avg_accuracy_pct
          FROM (${realPlayers(tx, ctx, last31(), georgiaToday())}) p
         WHERE p.game_variant IN ${tx.unsafe(QUIZ)} AND p.total_questions > 0`;
    },
  },
  {
    id: '8967843', // Overall Win Rate (%)
    note: 'All modes, forfeits included. Real players only (bots\' results are not counted); a draw is not a win.',
    async run(tx, ctx) {
      return tx`
        SELECT round(100.0 * count(*) FILTER (WHERE p.won) / nullif(count(*), 0), 1)::float8 AS win_rate_pct
          FROM (${realPlayers(tx, ctx, last31(), georgiaToday())}) p`;
    },
  },
  {
    id: '8967847', // % of Matches Going to Penalties
    note: 'Share of Ranked and Friendly 1v1 matches that reached a penalty shootout (the only modes with penalties), forfeits included. PostHog divided by every mode\'s matches.',
    async run(tx, ctx) {
      return tx`
        SELECT round(100.0 * count(*) FILTER (WHERE ${tx.unsafe(SHOOTOUT)}) / nullif(count(*), 0), 1)::float8 AS pct_matches_to_penalties
          FROM (${realMatches(tx, ctx, last31(), georgiaToday())}) m WHERE m.game_variant IN ${tx.unsafe(POSSESSION)}`;
    },
  },
  {
    id: '8967850', // Penalty shootouts per day
    note: 'Matches that reached a penalty shootout, even if no penalty was scored.',
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH x AS (SELECT m.day FROM (${realMatches(tx, ctx, f, t)}) m
                    WHERE m.game_variant IN ${tx.unsafe(POSSESSION)} AND ${tx.unsafe(SHOOTOUT)})
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day, count(x.day)::int AS penalty_shootouts
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d LEFT JOIN x ON x.day = d::date
         GROUP BY d ORDER BY d`;
    },
  },
  {
    id: '8967848', // Daily Challenges Completed (total)
    note: DAILY_GUESTS,
    async run(tx, ctx) {
      const t = georgiaToday();
      const f = last31();
      return tx`
        WITH c AS (${dailyCompletions(tx, ctx, f, t)})
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day, count(c.person)::int AS daily_challenges_completed
          FROM generate_series(${f}::date, ${t}::date, interval '1 day') d LEFT JOIN c ON c.day = d::date
         GROUP BY d ORDER BY d`;
    },
  },
];

/**
 * Answer accuracy by difficulty / category (8967844, 8967845). Kept out of matchesTiles: a month of answers can
 * only be read by scanning all of match_answers and match_questions (~1 GB), which took 9–23 s on the prod replica.
 */
function quizAnswers(tx: Tx, ctx: Ctx, from: string, to: string) {
  return tx`
    SELECT a.is_correct, mq.question_id, mq.category_id
      FROM matches m
      JOIN match_answers a ON a.match_id = m.id
      JOIN match_questions mq ON mq.match_id = a.match_id AND mq.q_index = a.q_index
      JOIN users u ON u.id = a.user_id
     WHERE NOT m.is_dev AND m.status = 'completed' AND m.game_variant IN ${tx.unsafe(QUIZ)}
       AND m.started_at >= ${dayStart(tx, from)} AND m.started_at < ${dayStart(tx, to)} + interval '1 day'
       AND a.answered_at >= ${dayStart(tx, from)}
       AND ${realIdentity(tx, 'u', ctx)}
  `;
}

const ACCURACY_NOTE = 'Real players\' answers in Ranked, Friendly and Party Quiz matches over the last 30 days (PostHog\'s answer event had no data).';

export const answerAccuracyTiles: TileDef[] = [
  {
    id: '8967844', // Answer Accuracy by Difficulty (%)
    note: ACCURACY_NOTE,
    async run(tx, ctx) {
      return tx`
        SELECT q.difficulty, round(100.0 * count(*) FILTER (WHERE x.is_correct) / count(*), 1)::float8 AS accuracy_pct
          FROM (${quizAnswers(tx, ctx, last31(), georgiaToday())}) x JOIN questions q ON q.id = x.question_id
         GROUP BY q.difficulty
         ORDER BY CASE q.difficulty WHEN 'easy' THEN 1 WHEN 'medium' THEN 2 WHEN 'hard' THEN 3 ELSE 4 END`;
    },
  },
  {
    id: '8967845', // Answer Accuracy by Category (%), the 25 most-answered categories
    note: `${ACCURACY_NOTE} The 25 most-answered categories.`,
    async run(tx, ctx) {
      return tx`
        SELECT coalesce(c.name ->> 'en', c.slug) AS category,
               round(100.0 * count(*) FILTER (WHERE x.is_correct) / count(*), 1)::float8 AS accuracy_pct
          FROM (${quizAnswers(tx, ctx, last31(), georgiaToday())}) x JOIN categories c ON c.id = x.category_id
         GROUP BY c.id, c.name, c.slug
         ORDER BY count(*) DESC LIMIT 25`;
    },
  },
];
