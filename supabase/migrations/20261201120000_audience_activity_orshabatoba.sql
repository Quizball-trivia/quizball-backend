-- ორშაბათობა show nights (live since 2026-11-23) were missing from audience.activity: they run on the Weekend League
-- tables as is_test tournaments, and the Weekend League branch skipped every test tournament. On prod that left ~130-190
-- show players out of DAU on each show night (and out of WAU/MAU when they played nothing else). Same function as
-- 20261124190000 with show answers counted under mode 'orshabatoba'. Days with show answers are marked not final so the
-- audience worker recounts them. Holds the worker's refresh lock for the whole migration (see 20261124190000).

SELECT pg_advisory_xact_lock(hashtext('audience.refresh_days'));

CREATE OR REPLACE FUNCTION audience.activity(p_from timestamptz, p_to timestamptz)
RETURNS TABLE (ident text, kind text, user_id uuid, guest_id text, mode text, at timestamptz)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $fn$
  WITH eligible AS (
    SELECT u.id, u.is_guest FROM users u
    WHERE NOT u.is_ai AND NOT u.is_seed AND NOT u.is_deleted AND u.deleted_at IS NULL
      AND u.partner_slug IS NULL AND coalesce(u.role, 'user') NOT IN ('admin', 'partner_staff')
  ),
  guest_acct AS (
    SELECT DISTINCT ON (g.guest_user_id) g.guest_user_id, g.guest_id::text AS guest_id
    FROM guest_journeys g WHERE g.guest_user_id IS NOT NULL ORDER BY g.guest_user_id, g.created_at
  ),
  account_guest AS (  -- guest account -> its browser guest id (one row per account)
    SELECT e.id AS user_id, coalesce(sa.guest_id, ui.subject, ga.guest_id) AS guest_id
    FROM eligible e
    LEFT JOIN LATERAL (
      SELECT i.subject FROM user_identities i WHERE i.user_id = e.id AND i.provider = 'guest' ORDER BY i.subject LIMIT 1
    ) ui ON true
    LEFT JOIN audience.guest_accounts sa ON sa.user_id = e.id
    LEFT JOIN guest_acct ga ON ga.guest_user_id = e.id
    WHERE e.is_guest
  ),
  guest_member AS (  -- browser guest -> the member it became
    SELECT g.guest_id::text AS guest_id, g.linked_user_id
    FROM guest_journeys g JOIN eligible m ON m.id = g.linked_user_id AND NOT m.is_guest
  ),
  acct AS (  -- plays recorded against a users row
    SELECT mp.user_id, CASE m.game_variant::text
             WHEN 'football_grid' THEN 'tic_tac_toe' WHEN 'ranked_sim' THEN 'ranked'
             WHEN 'friendly_party_quiz' THEN 'party_quiz' WHEN 'friendly_possession' THEN 'friendly'
             WHEN 'auction' THEN 'auction' ELSE coalesce(m.mode::text, 'match') END AS mode, m.started_at AS at
      FROM match_players mp JOIN matches m ON m.id = mp.match_id AND NOT m.is_dev
     WHERE m.started_at >= p_from AND m.started_at < p_to
    UNION ALL SELECT d.user_id, 'daily:' || d.challenge_type::text, d.completed_at FROM daily_challenge_completions d
     WHERE d.completed_at >= p_from AND d.completed_at < p_to
    UNION ALL SELECT g.user_id, g.mode, g.first_at  -- one per game, on the day of its first answer
      FROM (SELECT a.user_id, CASE WHEN wt.is_test THEN 'orshabatoba' ELSE 'weekend_league' END AS mode,
                   min(a.created_at) AS first_at
              FROM wl_answers a
              -- ორშაბათობა show nights are stored as test tournaments (to stay out of the Weekend League itself), but
              -- they are real play.
              JOIN wl_tournaments wt ON wt.id = a.tournament_id AND (NOT wt.is_test OR wt.config->>'event_slug' = 'orshabatoba')
             WHERE a.created_at >= p_from - interval '1 day' AND a.created_at < p_to
             GROUP BY a.user_id, a.tournament_id, a.game_index, wt.is_test) g
     WHERE g.first_at >= p_from AND g.first_at < p_to
    UNION ALL SELECT dp.user_id, 'duel:' || dm.game::text, dm.started_at
      FROM duel_matches dm JOIN duel_participants dp ON dp.match_id = dm.id
     WHERE dm.started_at >= p_from AND dm.started_at < p_to
    UNION ALL SELECT rs.user_id, 'room:' || rm.game::text, rm.started_at
      FROM room_matches rm JOIN room_seats rs ON rs.match_id = rm.id AND rs.admitted
     WHERE rm.started_at >= p_from AND rm.started_at < p_to
    UNION ALL SELECT r.user_id, 'squad_spin', r.created_at FROM squad_spin_rounds r WHERE r.created_at >= p_from AND r.created_at < p_to
    UNION ALL SELECT r.user_id, 'trivia_mines', r.created_at FROM trivia_mines_rounds r WHERE r.created_at >= p_from AND r.created_at < p_to
    UNION ALL SELECT r.user_id, 'free_kicks', r.created_at FROM free_kicks_rounds r WHERE r.created_at >= p_from AND r.created_at < p_to
    UNION ALL SELECT r.user_id, 'road_to_goal', r.created_at FROM road_to_goal_rounds r WHERE r.created_at >= p_from AND r.created_at < p_to
  ),
  runs AS (  -- user-or-guest tables
    SELECT r.user_id, r.guest_id::text AS guest_id, 'buscaminas' AS mode, r.created_at AS at FROM buscaminas_runs r WHERE r.created_at >= p_from AND r.created_at < p_to
    UNION ALL SELECT r.user_id, r.guest_id::text, 'minuto', r.created_at FROM minuto_runs r WHERE r.created_at >= p_from AND r.created_at < p_to
    UNION ALL SELECT r.user_id, r.guest_id::text, 'guess_the_goal', r.created_at FROM guess_the_goal_sessions r WHERE r.created_at >= p_from AND r.created_at < p_to
    UNION ALL SELECT r.user_id, r.guest_id::text, 'tenable', r.created_at FROM tenable_runs r WHERE r.created_at >= p_from AND r.created_at < p_to
    UNION ALL SELECT r.user_id, r.guest_id::text, 'shared_player', r.created_at FROM shared_player_runs r WHERE r.created_at >= p_from AND r.created_at < p_to
    UNION ALL SELECT r.user_id, r.guest_id::text, 'ultimo', r.created_at FROM ultimo_runs r WHERE r.created_at >= p_from AND r.created_at < p_to
    UNION ALL SELECT r.user_id, r.guest_id::text, 'pistas', r.created_at FROM pistas_runs r WHERE r.created_at >= p_from AND r.created_at < p_to
    UNION ALL SELECT r.user_id, r.guest_id::text, 'name_chain', r.created_at FROM name_chain_runs r WHERE r.created_at >= p_from AND r.created_at < p_to
    UNION ALL SELECT r.user_id, r.guest_id::text, 'football_race', r.created_at FROM football_race_runs r WHERE r.created_at >= p_from AND r.created_at < p_to
    UNION ALL SELECT r.user_id, r.guest_id::text, 'codenames', r.created_at FROM codenames_runs r WHERE r.created_at >= p_from AND r.created_at < p_to
    UNION ALL SELECT r.user_id, r.guest_id::text, 'dato_falso', r.created_at FROM dato_falso_runs r WHERE r.created_at >= p_from AND r.created_at < p_to
    UNION ALL SELECT r.user_id, r.guest_id::text, 'conexiones', r.created_at FROM conexiones_runs r WHERE r.created_at >= p_from AND r.created_at < p_to
    UNION ALL SELECT r.user_id, r.guest_id::text, 'darts501', r.created_at FROM darts501_runs r WHERE r.created_at >= p_from AND r.created_at < p_to
    UNION ALL SELECT r.user_id, r.guest_id::text, 'grid_daily', r.created_at FROM grid_daily_runs r WHERE r.created_at >= p_from AND r.created_at < p_to
    UNION ALL SELECT r.user_id, r.guest_id::text, 'draft', r.created_at FROM draft_runs_budget r WHERE r.created_at >= p_from AND r.created_at < p_to
    UNION ALL SELECT r.user_id, r.guest_id::text, 'draft', r.created_at FROM draft_runs_classic r WHERE r.created_at >= p_from AND r.created_at < p_to
    UNION ALL SELECT r.user_id, r.guest_id::text, 'draft', r.created_at FROM draft_runs_knowledge r WHERE r.created_at >= p_from AND r.created_at < p_to
    UNION ALL SELECT r.user_id, r.guest_id::text, 'draft', r.created_at FROM draft_free_runs r WHERE r.created_at >= p_from AND r.created_at < p_to
    UNION ALL SELECT NULL::uuid, g.guest_id::text, 'daily:' || g.challenge_type::text, g.created_at FROM guest_daily_completions g
     WHERE g.created_at >= p_from AND g.created_at < p_to
  ),
  resolved AS (
    SELECT a.user_id, e.is_guest, CASE WHEN e.is_guest THEN ag.guest_id END AS guest_id, a.mode, a.at
      FROM acct a JOIN eligible e ON e.id = a.user_id LEFT JOIN account_guest ag ON ag.user_id = a.user_id
    UNION ALL
    SELECT r.user_id, coalesce(e.is_guest, true), CASE WHEN e.is_guest IS DISTINCT FROM false THEN coalesce(r.guest_id, ag.guest_id) END, r.mode, r.at
      FROM runs r LEFT JOIN eligible e ON e.id = r.user_id LEFT JOIN account_guest ag ON ag.user_id = r.user_id
     WHERE (r.user_id IS NULL AND r.guest_id IS NOT NULL) OR e.id IS NOT NULL
  )
  SELECT CASE WHEN NOT x.is_guest THEN 'u:' || x.user_id::text
              ELSE coalesce('u:' || gm.linked_user_id::text, 'g:' || coalesce(x.guest_id, 'acct:' || x.user_id::text)) END AS ident,
         CASE WHEN x.is_guest THEN 'guest' ELSE 'registered' END AS kind,
         CASE WHEN NOT x.is_guest THEN x.user_id ELSE coalesce(gm.linked_user_id, x.user_id) END AS user_id,
         x.guest_id, x.mode, x.at
    FROM resolved x LEFT JOIN guest_member gm ON x.is_guest AND gm.guest_id = x.guest_id
$fn$;

-- Only the Georgia days that have show answers change.
UPDATE audience.refresh_state SET complete = false
 WHERE day IN (SELECT DISTINCT (a.created_at AT TIME ZONE 'Asia/Tbilisi')::date
                 FROM wl_answers a JOIN wl_tournaments wt ON wt.id = a.tournament_id
                WHERE wt.is_test AND wt.config->>'event_slug' = 'orshabatoba');
