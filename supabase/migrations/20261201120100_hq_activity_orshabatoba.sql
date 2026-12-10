-- HQ activity (DAU/WAU/MAU on the HQ pages) skipped ორშაბათობა show nights, which run on the Weekend League tables as
-- is_test tournaments. Same function as 20261114100000 with show answers counted; the show nights so far are re-rolled
-- under the rollup lock its writers take.

SET LOCAL lock_timeout = '5s';
SELECT pg_advisory_xact_lock(hashtext('hq.activity_days'));

CREATE OR REPLACE FUNCTION hq.activity_source_linked(p_from timestamptz, p_to timestamptz)
RETURNS TABLE (ident text, user_id uuid, at timestamptz, guest_ident text)
LANGUAGE plpgsql
STABLE
SET search_path = hq, public, pg_temp
AS $$
DECLARE
  t text;
  rel regclass;
  has_col boolean;
  q text := $q$
    SELECT 'u:' || mp.user_id::text, mp.user_id, m.started_at
      FROM public.match_players mp
      JOIN public.matches m ON m.id = mp.match_id AND NOT m.is_dev
      JOIN real_users ru ON ru.id = mp.user_id
     WHERE m.started_at >= $1 AND m.started_at < $2$q$;
BEGIN
  IF to_regclass('public.daily_challenge_completions') IS NOT NULL THEN
    q := q || $q$
      UNION ALL SELECT 'u:' || d.user_id::text, d.user_id, d.completed_at
        FROM public.daily_challenge_completions d JOIN real_users ru ON ru.id = d.user_id
       WHERE d.completed_at >= $1 AND d.completed_at < $2$q$;
  END IF;
  IF to_regclass('public.guest_daily_completions') IS NOT NULL THEN
    q := q || $q$
      UNION ALL SELECT 'g:' || g.guest_id::text, NULL::uuid, g.created_at
        FROM public.guest_daily_completions g
       WHERE g.created_at >= $1 AND g.created_at < $2 AND g.guest_id IS NOT NULL$q$;
  END IF;
  -- registered-only rounds: (user_id, created_at)
  -- Weekend League: one identity per participant; test tournaments excluded except ორშაბათობა show nights.
  IF to_regclass('public.wl_answers') IS NOT NULL AND to_regclass('public.wl_tournaments') IS NOT NULL THEN
    q := q || $q$
      UNION ALL SELECT 'u:' || a.user_id::text, a.user_id, a.created_at
        FROM public.wl_answers a
        JOIN real_users ru ON ru.id = a.user_id
        JOIN public.wl_tournaments wt ON wt.id = a.tournament_id
         AND (NOT wt.is_test OR wt.config->>'event_slug' = 'orshabatoba')
       WHERE a.created_at >= $1 AND a.created_at < $2$q$;
  END IF;
  -- Duels (Buscaminas / Pistas head-to-head): each real registered seat, when
  -- the duel started. Guest seats are users.is_guest friend-room accounts,
  -- which no surface counts (matches exclude them too).
  IF to_regclass('public.duel_participants') IS NOT NULL AND to_regclass('public.duel_matches') IS NOT NULL THEN
    q := q || $q$
      UNION ALL SELECT 'u:' || dp.user_id::text, dp.user_id, dm.started_at
        FROM public.duel_matches dm
        JOIN public.duel_participants dp ON dp.match_id = dm.id
        JOIN real_users ru ON ru.id = dp.user_id
       WHERE dm.started_at >= $1 AND dm.started_at < $2$q$;
  END IF;
  -- Friend rooms (Aproximado, Codenames, Tenable, … via roomRepo.insertMatch):
  -- each admitted real registered seat, when the room match started. Guest
  -- seats are users.is_guest accounts, not counted (as for matches and duels).
  IF to_regclass('public.room_seats') IS NOT NULL AND to_regclass('public.room_matches') IS NOT NULL THEN
    q := q || $q$
      UNION ALL SELECT 'u:' || rs.user_id::text, rs.user_id, rm.started_at
        FROM public.room_matches rm
        JOIN public.room_seats rs ON rs.match_id = rm.id AND rs.admitted
        JOIN real_users ru ON ru.id = rs.user_id
       WHERE rm.started_at >= $1 AND rm.started_at < $2$q$;
  END IF;
  FOREACH t IN ARRAY ARRAY['squad_spin_rounds', 'trivia_mines_rounds', 'free_kicks_rounds', 'road_to_goal_rounds'] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      q := q || format($f$
        UNION ALL SELECT 'u:' || r.user_id::text, r.user_id, r.created_at
          FROM public.%I r JOIN real_users ru ON ru.id = r.user_id
         WHERE r.created_at >= $1 AND r.created_at < $2$f$, t);
    END IF;
  END LOOP;
  -- user-or-guest surfaces: (user_id, guest_id, created_at)
  FOREACH t IN ARRAY ARRAY['guess_the_goal_sessions', 'ultimo_runs', 'name_chain_runs', 'buscaminas_runs', 'minuto_runs',
                           'pistas_runs', 'conexiones_runs', 'dato_falso_runs', 'codenames_runs', 'tenable_runs',
                           'football_race_runs', 'darts501_runs', 'grid_daily_runs', 'shared_player_runs'] LOOP
    rel := to_regclass('public.' || t);
    IF rel IS NOT NULL THEN
      SELECT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = rel AND a.attname = 'guest_id' AND NOT a.attisdropped)
        INTO has_col;
      q := q || format($f$
        UNION ALL SELECT COALESCE('u:' || r.user_id::text, %s), r.user_id, r.created_at
          FROM public.%I r
         WHERE r.created_at >= $1 AND r.created_at < $2
           AND (r.user_id IS NULL OR r.user_id IN (SELECT id FROM real_users))
           AND (r.user_id IS NOT NULL OR %s)$f$,
        CASE WHEN has_col THEN $c$'g:' || r.guest_id::text$c$ ELSE 'NULL' END, t,
        CASE WHEN has_col THEN 'r.guest_id IS NOT NULL' ELSE 'false' END);
    END IF;
  END LOOP;

  -- Guest accounts (users.is_guest: a guest playing ranked/Grid/auction, a duel or a friend room) count as guests.
  -- A guest account linked to its guest session (user_identities, provider 'guest') is the same person as that
  -- session's daily guest 'g:<session>'; an unlinked one counts as 'a:<user id>'.
  q := q || $q$
    UNION ALL SELECT ga.ident, NULL::uuid, m.started_at
      FROM public.match_players mp
      JOIN public.matches m ON m.id = mp.match_id AND NOT m.is_dev
      JOIN guest_accounts ga ON ga.id = mp.user_id
     WHERE m.started_at >= $1 AND m.started_at < $2$q$;
  IF to_regclass('public.duel_participants') IS NOT NULL AND to_regclass('public.duel_matches') IS NOT NULL THEN
    q := q || $q$
      UNION ALL SELECT ga.ident, NULL::uuid, dm.started_at
        FROM public.duel_matches dm
        JOIN public.duel_participants dp ON dp.match_id = dm.id
        JOIN guest_accounts ga ON ga.id = dp.user_id
       WHERE dm.started_at >= $1 AND dm.started_at < $2$q$;
  END IF;
  IF to_regclass('public.room_seats') IS NOT NULL AND to_regclass('public.room_matches') IS NOT NULL THEN
    q := q || $q$
      UNION ALL SELECT ga.ident, NULL::uuid, rm.started_at
        FROM public.room_matches rm
        JOIN public.room_seats rs ON rs.match_id = rm.id AND rs.admitted
        JOIN guest_accounts ga ON ga.id = rs.user_id
       WHERE rm.started_at >= $1 AND rm.started_at < $2$q$;
  END IF;

  -- A guest who signed up or logged in is the member they became: 'u:<member>', but user_id stays NULL (guest play).
  RETURN QUERY EXECUTE
    'WITH real_users AS (
       SELECT id FROM public.users WHERE NOT is_ai AND NOT is_seed AND NOT is_deleted AND NOT is_guest
     ), guest_accounts AS (
       SELECT u.id,
              COALESCE(''g:'' || (SELECT ui.subject FROM public.user_identities ui
                                   WHERE ui.user_id = u.id AND ui.provider = ''guest''
                                   ORDER BY ui.created_at LIMIT 1),
                       ''a:'' || u.id::text) AS ident
         FROM public.users u WHERE u.is_guest AND NOT u.is_ai AND NOT u.is_seed AND NOT u.is_deleted
     ), linked AS (
       SELECT l.ident, l.member_id FROM hq.linked_guest_idents() l
     )
     SELECT COALESCE(''u:'' || linked.member_id::text, s.ident), s.user_id, s.at,
            CASE WHEN linked.member_id IS NOT NULL THEN s.ident END
       FROM (' || q || ') s (ident, user_id, at)
       LEFT JOIN linked ON s.user_id IS NULL AND linked.ident = s.ident'
    USING p_from, p_to;
END;
$$;

-- Re-roll the Georgia days that have show answers (each call ~1 s; two days so far).
SELECT hq.refresh_activity_days(d, d)
  FROM (SELECT DISTINCT (a.created_at AT TIME ZONE 'Asia/Tbilisi')::date AS d
          FROM public.wl_answers a JOIN public.wl_tournaments wt ON wt.id = a.tournament_id
         WHERE wt.is_test AND wt.config->>'event_slug' = 'orshabatoba') days
 WHERE d >= (SELECT computed_from FROM hq.activity_rollup_state WHERE id);

-- hq.games_days (HQ games per day) also skipped the shows, and its days older than two are final. The backend now writes
-- hq.games_days_v2 (filled from scratch, show games included) and hq.analytics_snapshot reads it. A replica still running
-- the old code during the deploy keeps writing the old tables, which nothing reads any more, so it can't leave old counts
-- in the new ones. The old tables are dropped in a later release.
CREATE TABLE IF NOT EXISTS hq.games_days_v2 (
  day    date NOT NULL,
  mode   text NOT NULL,
  games  integer NOT NULL CHECK (games >= 0),
  PRIMARY KEY (day, mode)
);
CREATE TABLE IF NOT EXISTS hq.games_rollup_state_v2 (
  id                boolean PRIMARY KEY DEFAULT true CHECK (id),
  computed_from     date,
  complete_through  date,
  refreshed_at      timestamptz
);
INSERT INTO hq.games_rollup_state_v2 (id) VALUES (true) ON CONFLICT (id) DO NOTHING;
REVOKE ALL ON hq.games_days_v2, hq.games_rollup_state_v2 FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT ALL ON hq.games_days_v2, hq.games_rollup_state_v2 TO service_role';
  END IF;
END $$;

-- Same function as 20261130210000, reading the _v2 rollup (until it is filled, the raw count answers, as before).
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
    FROM hq.games_rollup_state_v2 st WHERE st.id;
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
    -- Matches with a real registered player, per Tbilisi day and mode: from the hq.games_days_v2 rollup (the backend
    -- refreshes it before calling this; see admin-stats gamesPerDay), else from the raw tables. Same rule and buckets.
    human_matches AS (
      SELECT g.day, g.mode, g.games AS n
        FROM hq.games_days_v2 g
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
