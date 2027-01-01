import type { TransactionSql } from '../../db/index.js';
import { sql } from '../../db/index.js';
import { cupKey, cupRuleIn, cupUntilKey } from '../daily/daily.countries.settings.js';
import { TIER_NAMES } from '../rank/rank.formula.js';
import { CUP_GAMES, type MemberActivity, type QuizMatchStats, type RankedFinal, type Rival, type Score, type SeasonInput } from './season-awards.rules.js';

/**
 * Everything a season's awards are decided from, read in the caller's REPEATABLE READ transaction (one snapshot), for
 * the exact season window [from, to). Members only (the season close's eligibility: no bots, seeds, guests, deleted,
 * banned, partner or staff accounts); a guest's play counts for the member it became (resolved now, frozen with the
 * result). Coin games (Squad Spin, Free Kicks, Trivia Mines) are left out of the activity.
 */

const db = (q: TransactionSql) => q as unknown as typeof sql;

/** Still a member account now (rechecked at grant time: an account deleted, banned or turned partner since the freeze). */
export const GRANT_ELIGIBLE_SQL = `NOT (COALESCE(u.is_ai, false) OR COALESCE(u.is_guest, false) OR COALESCE(u.is_seed, false) OR COALESCE(u.is_banned, false)
  OR COALESCE(u.is_deleted, false) OR u.deleted_at IS NOT NULL OR u.pending_deletion_at IS NOT NULL OR u.partner_slug IS NOT NULL
  OR coalesce(u.role, 'user') = 'partner_staff')`;
/** Who a season's result is decided from: members, and not staff (the owner's approved list decides the rest). */
export const MEMBER_SQL = `(${GRANT_ELIGIBLE_SQL} AND coalesce(u.role, 'user') NOT IN ('admin', 'partner_staff'))`;

const COIN_GAMES = ['squad_spin', 'free_kicks', 'trivia_mines'];

/** A daily cup game's run table (completed runs, summed score). */
const RUN_TABLES: Record<string, string> = {
  tenable: 'tenable_runs', football_draft: 'draft_runs_budget', played_for_both: 'shared_player_runs', minesweeper: 'buscaminas_runs',
  what_minute: 'minuto_runs', darts_501: 'darts501_runs', name_chain: 'name_chain_runs', clues: 'pistas_runs', codenames: 'codenames_runs',
  dato_falso: 'dato_falso_runs', connections: 'conexiones_runs', horserace: 'football_race_runs', ultimo: 'ultimo_runs',
};

/** The daily cup games that can have a country's own day (daily.countries.ts), by the name of their switches. */
const COUNTRY_DAYS: Record<string, string> = { played_for_both: 'shared-player', tenable: 'tenable', horserace: 'football-race' };

export interface SeasonWindow { season: number; from: Date; to: Date }

/** Georgia calendar days in [from, to): day 0 is the day `from` falls on. */
export function georgiaDays(from: Date, to: Date): { first: string; count: number } {
  const day = (d: Date) => new Date(d.getTime() + 4 * 3_600_000).toISOString().slice(0, 10);
  const first = day(from);
  const last = day(new Date(to.getTime() - 1));
  return { first, count: Math.round((Date.parse(last) - Date.parse(first)) / 86_400_000) + 1 };
}

export async function readSeason(tx: TransactionSql, w: SeasonWindow, resetBatchId: string): Promise<Omit<SeasonInput, 'excluded'>> {
  const q = db(tx);
  const member = q.unsafe(MEMBER_SQL);
  const { first, count } = georgiaDays(w.from, w.to);

  // The season's activity once (exact timestamps), members only.
  await q`
    CREATE TEMP TABLE season_activity ON COMMIT DROP AS
    SELECT a.user_id, a.mode, a.at, ((a.at AT TIME ZONE 'Asia/Tbilisi')::date - ${first}::date) AS day_ix
      FROM audience.activity(${w.from}, ${w.to}) a JOIN users u ON u.id = a.user_id
     WHERE a.ident LIKE 'u:%' AND ${member} AND NOT (a.mode = ANY(${COIN_GAMES}::text[]))`;

  const activity = await q<Array<{ user_id: string; created_at: Date; country: string | null; days: number[]; plays: number; games: Record<string, number>; big_day: number; big_plays: number }>>`
    WITH a AS (
      SELECT user_id, day_ix, CASE WHEN mode IN ('ranked', 'friendly') THEN 'quiz_match' ELSE regexp_replace(mode, '^(room|duel):', '') END AS game
        FROM season_activity WHERE NOT (mode = ANY(${COIN_GAMES}::text[]))
    ),
    per_day AS (SELECT user_id, day_ix, count(*)::int AS plays FROM a GROUP BY 1, 2),
    per_user AS (SELECT user_id, array_agg(day_ix ORDER BY day_ix) AS days, sum(plays)::int AS plays FROM per_day GROUP BY 1),
    big AS (SELECT DISTINCT ON (user_id) user_id, day_ix, plays FROM per_day ORDER BY user_id, plays DESC, day_ix),
    per_game AS (SELECT user_id, jsonb_object_agg(game, n) AS games FROM (SELECT user_id, game, count(*)::int AS n FROM a GROUP BY 1, 2) g GROUP BY 1)
    SELECT u.id AS user_id, u.created_at, u.country, pu.days, pu.plays, pg.games, b.day_ix AS big_day, b.plays AS big_plays
      FROM per_user pu JOIN users u ON u.id = pu.user_id JOIN big b ON b.user_id = pu.user_id JOIN per_game pg ON pg.user_id = pu.user_id`;

  const members: MemberActivity[] = activity.map((r) => ({
    userId: r.user_id, createdAt: new Date(r.created_at).toISOString(), country: r.country, days: (r.days ?? []).map(Number), plays: Number(r.plays),
    games: r.games ?? {}, bigDay: { day: Number(r.big_day), plays: Number(r.big_plays) },
  }));

  // The archive's own leaderboard order, decided here at the database's precision (a JS Date drops microseconds).
  const rankedRows = await q<Array<{ user_id: string; rp: number; tier: string; archive_rank: number }>>`
    SELECT a.user_id, a.rp, a.tier,
           row_number() OVER (ORDER BY a.rp DESC, a.last_ranked_match_at ASC NULLS LAST, a.user_id)::int AS archive_rank
      FROM ranked_profiles_archive a JOIN users u ON u.id = a.user_id
     WHERE a.reset_batch_id = ${resetBatchId} AND a.placement_status = 'placed' AND ${member}`;
  const ranked: RankedFinal[] = rankedRows
    .map((r) => ({ userId: r.user_id, rp: Number(r.rp), tier: r.tier, grade: TIER_NAMES.indexOf(r.tier as (typeof TIER_NAMES)[number]) + 1, archiveRank: Number(r.archive_rank) }))
    .filter((r) => r.grade >= 1);

  // Quiz Match (ranked + friendly), plus every match's hour for the story.
  await q`
    CREATE TEMP TABLE season_matches ON COMMIT DROP AS
    SELECT m.id, m.game_variant::text AS variant, m.winner_user_id, m.started_at, m.ended_at
      FROM matches m WHERE m.started_at >= ${w.from} AND m.started_at < ${w.to} AND NOT m.is_dev AND m.status = 'completed'`;
  const qmRows = await q<Array<Record<string, number | string | null>>>`
    WITH p AS (
      SELECT mp.user_id, m.id, m.variant, m.winner_user_id, m.started_at, m.ended_at, coalesce(mp.goals, 0) AS goals, coalesce(mp.correct_answers, 0) AS correct,
             mp.avg_time_ms, extract(hour FROM m.started_at AT TIME ZONE 'Asia/Tbilisi')::int AS h,
             EXISTS (SELECT 1 FROM match_players op JOIN users o ON o.id = op.user_id
                      WHERE op.match_id = m.id AND op.user_id <> mp.user_id AND NOT COALESCE(o.is_ai, false) AND NOT COALESCE(o.is_seed, false)) AS vs_human
        FROM season_matches m JOIN match_players mp ON mp.match_id = m.id
       WHERE m.variant IN ('ranked_sim', 'friendly_possession')
    ),
    best AS (SELECT DISTINCT ON (user_id) user_id, started_at FROM p ORDER BY user_id, goals DESC, started_at)
    SELECT p.user_id, count(*)::int AS matches, count(*) FILTER (WHERE winner_user_id = p.user_id)::int AS wins,
           count(*) FILTER (WHERE variant = 'ranked_sim')::int AS ranked_matches,
           count(*) FILTER (WHERE variant = 'ranked_sim' AND winner_user_id = p.user_id)::int AS ranked_wins,
           count(*) FILTER (WHERE variant = 'ranked_sim' AND vs_human)::int AS ranked_vs_humans,
           count(*) FILTER (WHERE variant = 'ranked_sim' AND vs_human AND winner_user_id = p.user_id)::int AS ranked_wins_vs_humans,
           sum(goals)::int AS goals, sum(correct)::int AS correct, round(avg(avg_time_ms) FILTER (WHERE avg_time_ms > 0))::int AS avg_ms,
           max(goals)::int AS best_goals, min(b.started_at)::text AS best_goals_at,
           count(*) FILTER (WHERE h BETWEEN 1 AND 5)::int AS night, count(*) FILTER (WHERE h BETWEEN 6 AND 8)::int AS early
      FROM p JOIN users u ON u.id = p.user_id JOIN best b ON b.user_id = p.user_id WHERE ${member} GROUP BY p.user_id`;
  const timeRows = await q<Array<{ user_id: string; hours: number; fav_hour: number | null; fav_dow: number | null }>>`
    SELECT mp.user_id, round((sum(extract(epoch FROM m.ended_at - m.started_at)) FILTER (WHERE m.ended_at - m.started_at < interval '1 hour') / 3600.0)::numeric, 1)::float AS hours,
           mode() WITHIN GROUP (ORDER BY extract(hour FROM m.started_at AT TIME ZONE 'Asia/Tbilisi'))::int AS fav_hour,
           mode() WITHIN GROUP (ORDER BY extract(isodow FROM m.started_at AT TIME ZONE 'Asia/Tbilisi'))::int AS fav_dow
      FROM season_matches m JOIN match_players mp ON mp.match_id = m.id JOIN users u ON u.id = mp.user_id
     WHERE m.variant <> 'auction' AND ${member} GROUP BY mp.user_id`;
  const time = new Map(timeRows.map((r) => [r.user_id, r]));
  const n = (v: unknown) => Number(v ?? 0);
  const quizMatch: QuizMatchStats[] = qmRows.map((r) => {
    const t = time.get(r.user_id as string);
    return {
      userId: r.user_id as string, matches: n(r.matches), wins: n(r.wins), rankedMatches: n(r.ranked_matches), rankedWins: n(r.ranked_wins),
      rankedVsHumans: n(r.ranked_vs_humans), rankedWinsVsHumans: n(r.ranked_wins_vs_humans), goals: n(r.goals), correct: n(r.correct),
      avgMs: r.avg_ms == null ? null : n(r.avg_ms), bestGoals: n(r.best_goals), bestGoalsAt: (r.best_goals_at as string | null) ?? null,
      night: n(r.night), early: n(r.early), hours: t ? Number(t.hours ?? 0) : 0, favHour: t?.fav_hour ?? null, favDow: t?.fav_dow ?? null,
    };
  });

  // Cup standings.
  const scores: Record<string, Score[]> = {};
  const toScores = (rows: Array<{ user_id: string; value: number; days?: number | null; played?: number | null }>): Score[] =>
    rows.map((r) => ({ userId: r.user_id, value: Number(r.value), ...(r.days != null ? { days: Number(r.days) } : {}), ...(r.played != null ? { played: Number(r.played) } : {}) }));
  for (const g of CUP_GAMES) {
    if (g.source === 'daily') {
      const table = RUN_TABLES[g.key];
      if (!table) throw new Error(`season awards: no run table for ${g.key}`);
      // The daily leaderboards' rule: ranked, finished runs only (no archive or late practice runs; ranked runs are
      // always a member's). Football Draft packs its score (points × 1,000,000 + tiebreakers): its points are summed.
      // The points of a country's own day count only when the owner said so, by the word this season was played under. It is a
      // finished daily either way (Daily Hero); a member with no points has no place in the cup and what is made of it.
      const own = COUNTRY_DAYS[g.key];
      const words = own ? await q<Array<{ key: string; value: unknown }>>`SELECT key, value FROM harness.policies WHERE key IN (${cupKey(own)}, ${cupUntilKey(own)})` : [];
      const word = (key: string) => words.find((r) => r.key === key)?.value;
      const counts = own ? cupRuleIn(w.season, word(cupKey(own)), word(cupUntilKey(own))) === 'counts' : true;
      const points = g.key === 'football_draft' ? q`floor(r.score / 1000000)` : q`r.score`;
      scores[g.key] = toScores(await q`
        SELECT r.user_id, coalesce(sum(${points})${own && !counts ? q` FILTER (WHERE r.market = '')` : q``}, 0)::bigint AS value, count(DISTINCT r.day)::int AS days
          FROM ${q(table)} r JOIN users u ON u.id = r.user_id
         WHERE r.done AND r.ranked AND r.completed_at >= ${w.from} AND r.completed_at < ${w.to} AND ${member} GROUP BY r.user_id`);
    } else if (g.source === 'ttt_wins' || g.source === 'auction_wins') {
      const variant = g.source === 'ttt_wins' ? 'football_grid' : 'auction';
      scores[g.key] = toScores(await q`
        SELECT mp.user_id, count(*) FILTER (WHERE ${variant === 'auction' ? q`mp.placement = 1` : q`m.winner_user_id = mp.user_id`})::int AS value, count(*)::int AS played
          FROM season_matches m JOIN match_players mp ON mp.match_id = m.id JOIN users u ON u.id = mp.user_id
         WHERE m.variant = ${variant} AND ${member} GROUP BY mp.user_id`);
    } else if (g.source === 'ggt') {
      // Answered goals only; a guest's sessions count for the member they became (as the recap's activity does).
      scores[g.key] = toScores(await q`
        SELECT o.owner AS user_id, sum(coalesce(s.points, 0) + coalesce(s.bonus_points, 0))::bigint AS value, count(*)::int AS played
          FROM guess_the_goal_sessions s
          LEFT JOIN guest_journeys gj ON s.user_id IS NULL AND gj.guest_id::text = s.guest_id::text
          CROSS JOIN LATERAL (SELECT coalesce(s.user_id, gj.linked_user_id) AS owner) o
          JOIN users u ON u.id = o.owner
         WHERE s.guessed_at IS NOT NULL AND s.created_at >= ${w.from} AND s.created_at < ${w.to} AND ${member} GROUP BY o.owner`);
    } else if (g.source === 'classics') {
      scores[g.key] = toScores(await q`
        SELECT d.user_id, count(*)::int AS value, count(DISTINCT d.challenge_day)::int AS days
          FROM daily_challenge_completions d JOIN users u ON u.id = d.user_id
         WHERE d.completed_at >= ${w.from} AND d.completed_at < ${w.to} AND ${member} GROUP BY d.user_id`);
    }
  }

  // Daily Grid (Tic Tac Toe's daily): no cup of its own, but its finished days count for Daily Hero.
  scores.daily_grid = toScores(await q`
    SELECT r.user_id, count(*)::int AS value, count(DISTINCT r.day)::int AS days
      FROM grid_daily_runs r JOIN users u ON u.id = r.user_id
     WHERE r.done AND r.ranked AND r.completed_at >= ${w.from} AND r.completed_at < ${w.to} AND ${member} GROUP BY r.user_id`);

  // Room games: first places in rooms with 2+ members (bots and guests do not make a room count).
  const roomRows = await q<Array<{ game: string; user_id: string; value: number; played: number }>>`
    WITH s AS (
      SELECT r.game::text AS game, r.id, (e->>'userId')::uuid AS uid, (e->>'place')::int AS place
        FROM room_matches r CROSS JOIN LATERAL jsonb_array_elements(r.result->'standings') e
       WHERE r.status = 'completed' AND r.started_at >= ${w.from} AND r.started_at < ${w.to}
         AND coalesce((e->>'withdrawn')::boolean, false) = false AND (e->>'userId') ~ '^[0-9a-f-]{36}$'
    ),
    sm AS (SELECT s.* FROM s JOIN users u ON u.id = s.uid WHERE ${member}),
    rooms AS (SELECT id FROM sm GROUP BY id HAVING count(*) >= 2)
    SELECT sm.game, sm.uid AS user_id, count(*) FILTER (WHERE sm.place = 1)::int AS value, count(*)::int AS played
      FROM sm JOIN rooms USING (id) GROUP BY 1, 2`;
  const rooms: Record<string, Score[]> = {};
  for (const r of roomRows) (rooms[r.game] ??= []).push({ userId: r.user_id, value: Number(r.value), played: Number(r.played) });

  // Rivals: the member each member faced most (Quiz Match + Tic Tac Toe).
  const rivalRows = await q<Array<{ user_id: string; rival_id: string; n: number; w: number; l: number }>>`
    WITH pairs AS (
      SELECT mp.user_id, op.user_id AS rival_id, count(*)::int AS n,
             count(*) FILTER (WHERE m.winner_user_id = mp.user_id)::int AS w, count(*) FILTER (WHERE m.winner_user_id = op.user_id)::int AS l
        FROM season_matches m JOIN match_players mp ON mp.match_id = m.id
        JOIN match_players op ON op.match_id = m.id AND op.user_id <> mp.user_id
        JOIN users u ON u.id = mp.user_id JOIN users o ON o.id = op.user_id
       WHERE m.variant IN ('ranked_sim', 'friendly_possession', 'football_grid') AND ${member}
         AND NOT (COALESCE(o.is_ai, false) OR COALESCE(o.is_guest, false) OR COALESCE(o.is_seed, false) OR COALESCE(o.is_deleted, false))
       GROUP BY 1, 2
    )
    SELECT DISTINCT ON (user_id) user_id, rival_id, n, w, l FROM pairs ORDER BY user_id, n DESC, rival_id`;
  const rivals: Rival[] = rivalRows.map((r) => ({ userId: r.user_id, rivalId: r.rival_id, n: Number(r.n), w: Number(r.w), l: Number(r.l) }));

  return { season: w.season, from: w.from.toISOString(), to: w.to.toISOString(), seasonDays: count, members, ranked, quizMatch, scores, rooms, rivals };
}
