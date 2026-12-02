-- HQ Analytics speed: games per Tbilisi day and mode as a rollup.
--
-- Production (2026-11-30, evening): the page's cold load spent ~5 s in hq.analytics_snapshot and ~6 s in
-- admin-stats gamesPerDay, both recounting 30 days of raw play (121k matches, each checked for a real player).
-- hq.games_days keeps the same counts per day; the backend (admin-stats.repo ensureGamesDays) fills finished days
-- once and recomputes yesterday and today at most once a minute, under an advisory lock, with the exact query that
-- gamesPerDay ran before. hq.analytics_snapshot reads its match counts from it instead of the raw tables.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS hq.games_days (
  day    date NOT NULL,
  mode   text NOT NULL,
  games  integer NOT NULL CHECK (games >= 0),
  PRIMARY KEY (day, mode)
);

CREATE TABLE IF NOT EXISTS hq.games_rollup_state (
  id                boolean PRIMARY KEY DEFAULT true CHECK (id),
  computed_from     date,          -- earliest day present in hq.games_days
  complete_through  date,          -- days <= this were recounted once at least two days old (final)
  refreshed_at      timestamptz
);
INSERT INTO hq.games_rollup_state (id) VALUES (true) ON CONFLICT (id) DO NOTHING;

REVOKE ALL ON hq.games_days, hq.games_rollup_state FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT ALL ON hq.games_days, hq.games_rollup_state TO service_role';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION hq.analytics_snapshot(p_days integer DEFAULT 30)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'hq', 'public', 'pg_temp'
AS $function$
DECLARE
  v_days integer := LEAST(GREATEST(p_days, 1), 90);
  v_today date := (now() AT TIME ZONE 'Asia/Tbilisi')::date;
  v_first date := v_today - (LEAST(GREATEST(p_days, 1), 90) - 1);
  v_rollup boolean;
BEGIN
  -- The rollup answers only when it covers the window, is final up to two days ago and was refreshed in the last
  -- 15 minutes; otherwise (first minutes after the deploy, or a caller that did not refresh it) the raw count below
  -- answers, as it did before.
  SELECT coalesce(st.computed_from <= v_first AND st.complete_through >= v_today - 2
                  AND st.refreshed_at > now() - interval '15 minutes', false) INTO v_rollup
    FROM hq.games_rollup_state st WHERE st.id;
  v_rollup := coalesce(v_rollup, false);
  PERFORM hq.ensure_activity_days(LEAST(v_first, v_today - 29));
  PERFORM hq.assert_activity_covered(LEAST(v_first, v_today - 29));
  RETURN (
    WITH real_users AS (
      SELECT u.id, u.country, u.created_at
        FROM public.users u
       WHERE NOT u.is_ai AND NOT u.is_seed AND NOT u.is_guest AND NOT u.is_deleted
    ),
    -- Re-apply today's eligibility to registered identities (an account
    -- deleted or flagged since the day was rolled up stops counting); guests
    -- ('g:' rows, user_id NULL) are unaffected.
    activity AS (
      SELECT ad.day, ad.ident, ad.user_id
        FROM hq.activity_days ad
        LEFT JOIN real_users ru ON ru.id = ad.user_id
       WHERE ad.day >= LEAST(v_first, v_today - 29)
         AND (ad.user_id IS NULL OR ru.id IS NOT NULL)
    ),
    -- Matches with a real registered player, per Tbilisi day and mode: from the hq.games_days rollup (the backend
    -- refreshes it before calling this; see admin-stats gamesPerDay), else from the raw tables. Same rule and buckets.
    human_matches AS (
      SELECT g.day, g.mode, g.games AS n
        FROM hq.games_days g
       WHERE v_rollup AND g.day >= v_first AND g.mode IN ('grid', 'party_quiz', 'auction', 'ranked', 'friendly')
      UNION ALL
      SELECT (m.started_at AT TIME ZONE 'Asia/Tbilisi')::date,
             CASE
               WHEN m.game_variant = 'football_grid' THEN 'grid'
               WHEN m.game_variant = 'friendly_party_quiz' THEN 'party_quiz'
               WHEN m.mode = 'auction' THEN 'auction'
               WHEN m.mode = 'ranked' THEN 'ranked'
               ELSE 'friendly'
             END,
             1
        FROM public.matches m
       WHERE NOT v_rollup AND NOT m.is_dev
         AND m.started_at >= (v_first::timestamp AT TIME ZONE 'Asia/Tbilisi')
         AND EXISTS (SELECT 1 FROM public.match_players mp JOIN real_users ru ON ru.id = mp.user_id
                      WHERE mp.match_id = m.id)
    ),
    days AS (SELECT generate_series(v_first, v_today, interval '1 day')::date AS day),
    new_by_day AS (
      SELECT (ru.created_at AT TIME ZONE 'Asia/Tbilisi')::date AS day, count(*) AS n
        FROM real_users ru
       WHERE ru.created_at >= (v_first::timestamp AT TIME ZONE 'Asia/Tbilisi')
       GROUP BY 1
    ),
    active_by_day AS (
      SELECT day, count(*) FILTER (WHERE user_id IS NOT NULL) AS registered, count(*) AS all_idents
        FROM activity WHERE day >= v_first GROUP BY day
    ),
    matches_by_day AS (SELECT day, sum(n) AS n FROM human_matches GROUP BY day)
    SELECT jsonb_build_object(
      'generated_at', now(),
      'timezone', 'Asia/Tbilisi',
      'days', v_days,
      'total_registered_users', (SELECT count(*) FROM real_users),
      'series', (
        SELECT COALESCE(jsonb_agg(jsonb_build_object(
                 'date', d.day::text,
                 'new_users', COALESCE(nu.n, 0),
                 'active_players', COALESCE(ap.registered, 0),
                 'active_all', COALESCE(ap.all_idents, 0),
                 'matches', COALESCE(mt.n, 0)
               ) ORDER BY d.day), '[]'::jsonb)
          FROM days d
          LEFT JOIN new_by_day nu ON nu.day = d.day
          LEFT JOIN active_by_day ap ON ap.day = d.day
          LEFT JOIN matches_by_day mt ON mt.day = d.day
      ),
      'actives', (
        SELECT jsonb_build_object(
          'dau', count(DISTINCT a.user_id) FILTER (WHERE a.day = v_today),
          'wau', count(DISTINCT a.user_id) FILTER (WHERE a.day > v_today - 7),
          'mau', count(DISTINCT a.user_id) FILTER (WHERE a.day > v_today - 30)
        ) FROM activity a WHERE a.user_id IS NOT NULL
      ),
      'actives_all', (
        SELECT jsonb_build_object(
          'dau', count(DISTINCT a.ident) FILTER (WHERE a.day = v_today),
          'wau', count(DISTINCT a.ident) FILTER (WHERE a.day > v_today - 7),
          'mau', count(DISTINCT a.ident) FILTER (WHERE a.day > v_today - 30)
        ) FROM activity a
      ),
      'modes', COALESCE((
        SELECT jsonb_agg(jsonb_build_object('mode', mode, 'matches', n) ORDER BY n DESC, mode)
          FROM (SELECT mode, sum(n) AS n FROM human_matches GROUP BY mode) s
      ), '[]'::jsonb),
      'modes_by_day', COALESCE((
        SELECT jsonb_agg(jsonb_build_object('date', day::text, 'mode', mode, 'matches', n) ORDER BY day, mode)
          FROM (SELECT day, mode, sum(n) AS n FROM human_matches GROUP BY day, mode) s
      ), '[]'::jsonb),
      'countries', COALESCE((
        SELECT jsonb_agg(jsonb_build_object('country', country, 'players', players, 'registered', registered)
                         ORDER BY players DESC, registered DESC, country)
          FROM (
            SELECT COALESCE(NULLIF(ru.country, ''), 'unknown') AS country,
                   count(*) FILTER (WHERE ap.user_id IS NOT NULL) AS players,
                   count(*) AS registered
              FROM real_users ru
              LEFT JOIN (SELECT DISTINCT a.user_id FROM activity a WHERE a.day >= v_first AND a.user_id IS NOT NULL) ap
                ON ap.user_id = ru.id
             GROUP BY 1
          ) c
      ), '[]'::jsonb)
    )
  );
END;
$function$;
