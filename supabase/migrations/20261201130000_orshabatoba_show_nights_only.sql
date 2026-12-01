-- ორშაბათობა: only real show nights count as play. A show night is the weekly host-run tournament keyed by
-- config.event_date (as the product's own history counts them); a rehearsal built with the admin/ops create-test route
-- can carry event_slug too, but no event_date. Same functions as 20261201120000 / 20261201120100 with that condition.
-- Days with rehearsal answers (none on production when this was written) are recounted.

SET LOCAL lock_timeout = '5s';
SELECT pg_advisory_xact_lock(hashtext('audience.refresh_days'));
SELECT pg_advisory_xact_lock(hashtext('hq.activity_days'));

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
              JOIN wl_tournaments wt ON wt.id = a.tournament_id AND (NOT wt.is_test OR (wt.config->>'event_slug' = 'orshabatoba' AND wt.config ? 'event_date'))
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
         AND (NOT wt.is_test OR (wt.config->>'event_slug' = 'orshabatoba' AND wt.config ? 'event_date'))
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

-- Recount the days a rehearsal may have counted on (none on production when written).
SELECT hq.refresh_activity_days(d, d)
  FROM (SELECT DISTINCT (a.created_at AT TIME ZONE 'Asia/Tbilisi')::date AS d
          FROM public.wl_answers a JOIN public.wl_tournaments wt ON wt.id = a.tournament_id
         WHERE wt.is_test AND wt.config->>'event_slug' = 'orshabatoba' AND NOT wt.config ? 'event_date') days
 WHERE d >= (SELECT computed_from FROM hq.activity_rollup_state WHERE id);
UPDATE audience.refresh_state SET complete = false
 WHERE day IN (SELECT DISTINCT (a.created_at AT TIME ZONE 'Asia/Tbilisi')::date
                 FROM wl_answers a JOIN wl_tournaments wt ON wt.id = a.tournament_id
                WHERE wt.is_test AND wt.config->>'event_slug' = 'orshabatoba' AND NOT wt.config ? 'event_date');
