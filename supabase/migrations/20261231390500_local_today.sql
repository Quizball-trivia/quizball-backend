-- How many of today's places in each solo game are the player's country's own, for the home page: what was dealt, once the day's
-- set is made, and before that what the draw (harness.local_draw, 20261231390300) could still give them. Reads only, and takes no lock.
CREATE FUNCTION harness.local_today(p_user uuid) RETURNS TABLE (country text, game text, places integer)
LANGUAGE sql STABLE SET search_path = '' AS $$
  WITH today AS (SELECT (now() AT TIME ZONE 'UTC')::date AS day),
  me AS (SELECT c.country FROM public.users u CROSS JOIN LATERAL (SELECT harness.local_desk_country(u.country) AS country) c WHERE u.id = p_user AND harness.local_country_on(c.country)),
  games AS (SELECT me.country, g.game, harness.local_places(g.game) AS places FROM me CROSS JOIN (VALUES ('moneyDrop'), ('careerPath'), ('missingXi'), ('countdown')) AS g (game)),
  dealt AS (
    SELECT g.country, g.game, g.places, a.items IS NOT NULL AS made,
           (SELECT count(*) FROM harness.local_desk_served s WHERE s.user_id = p_user AND s.day = t.day AND s.game = g.game
               AND (a.items IS NULL OR a.items @> jsonb_build_array(jsonb_build_object('id', s.question_id))))::integer AS n
      FROM games g CROSS JOIN today t LEFT JOIN public.daily_challenge_attempts a ON a.user_id = p_user AND a.challenge_type = g.game AND a.challenge_day = t.day
     WHERE g.places > 0)
  SELECT d.country, d.game, CASE WHEN d.made OR d.n >= d.places THEN d.n ELSE d.n + (
      SELECT count(*) FROM (
        SELECT 1 FROM (
          SELECT q.id, q.difficulty FROM public.daily_home_items h JOIN public.questions q ON q.id = h.question_id AND q.status = 'published'
           WHERE h.challenge_type = d.game AND h.market = d.country AND h.ready_at IS NOT NULL AND h.out_at IS NULL
          UNION ALL SELECT l.id, l.difficulty FROM harness.local_desk_questions l WHERE l.game = d.game AND l.country = d.country AND l.state = 'ready' AND l.bank_question_id IS NULL
        ) s CROSS JOIN today t
         WHERE (s.difficulty <> 'hard' OR (t.day - date '2026-01-01') % 3 = 0)
           AND NOT EXISTS (SELECT 1 FROM harness.local_desk_served x WHERE x.user_id = p_user AND x.question_id = s.id)
           AND NOT EXISTS (SELECT 1 FROM public.daily_challenge_served_questions x WHERE x.user_id = p_user AND x.question_id = s.id)
           AND harness.local_item_open(d.game, d.country, s.id)
         LIMIT d.places - d.n) AS could)::integer END
    FROM dealt d
$$;
REVOKE ALL ON FUNCTION harness.local_today(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION harness.local_today(uuid) TO service_role;
