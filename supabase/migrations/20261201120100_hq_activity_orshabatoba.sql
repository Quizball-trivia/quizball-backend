-- HQ activity (DAU/WAU/MAU on the HQ pages) skipped ორშაბათობა show nights, which run on the Weekend League tables as
-- is_test tournaments. Same function as 20261114100000 with show answers counted; the show nights so far are re-rolled
-- under the rollup lock its writers take.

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
 WHERE d >= (SELECT min(day) FROM hq.activity_days);

-- hq.games_days (HQ games per day, admin-stats gamesInRange) also skipped the shows, and days older than two are final.
-- Pull its finality back to the day before the first show night; the backend recounts from there with the new query.
UPDATE hq.games_rollup_state
   SET complete_through = LEAST(complete_through,
         (SELECT min((a.created_at AT TIME ZONE 'Asia/Tbilisi')::date) - 1
            FROM public.wl_answers a JOIN public.wl_tournaments wt ON wt.id = a.tournament_id
           WHERE wt.is_test AND wt.config->>'event_slug' = 'orshabatoba'))
 WHERE id;
