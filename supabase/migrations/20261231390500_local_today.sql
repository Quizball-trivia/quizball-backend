-- How many of today's places in each solo game are the player's country's own, for the home page: what was dealt, once the day's
-- set is made, and before that what the draw (harness.local_draw) could still give them, never more than the game plays. In two
-- steps, because asking whether a question is open is the dear part: the first is the same for a whole country and is kept for a
-- minute by the servers, the second is a player's own. Both read only, and take no lock.
CREATE FUNCTION harness.local_open_now(p_country text) RETURNS TABLE (game text, places integer, soft uuid[], hard uuid[])
LANGUAGE sql STABLE SET search_path = '' AS $$
  -- A Countdown is two rounds, whatever its settings say.
  WITH games AS (SELECT g.game, least(harness.local_places(g.game), g.most, coalesce((s.settings ->> g.count)::integer, 0)) AS places
                   FROM (VALUES ('moneyDrop', 'questionCount', 5), ('careerPath', 'questionCount', 5), ('missingXi', 'squadCount', 5), ('countdown', 'roundCount', 2)) AS g (game, count, most)
                   JOIN public.daily_challenge_configs s ON s.challenge_type = g.game AND s.is_active
                  WHERE harness.local_country_on(p_country))
  SELECT g.game, g.places, coalesce(array_agg(q.id) FILTER (WHERE q.difficulty <> 'hard'), '{}'), coalesce(array_agg(q.id) FILTER (WHERE q.difficulty = 'hard'), '{}')
    FROM games g LEFT JOIN LATERAL (
      SELECT q.id, q.difficulty FROM public.daily_home_items h JOIN public.questions q ON q.id = h.question_id AND q.status = 'published' JOIN public.question_payloads p ON p.question_id = q.id
       WHERE h.challenge_type = g.game AND h.market = p_country AND h.ready_at IS NOT NULL AND h.out_at IS NULL
         -- What these two games leave out of their own accord.
         AND (g.game <> 'moneyDrop' OR coalesce(jsonb_typeof(p.payload -> 'image'), 'null') = 'null') AND (g.game <> 'missingXi' OR jsonb_typeof(p.payload -> 'verified') = 'object')
         AND harness.local_item_open(g.game, p_country, q.id)) q ON true
   WHERE g.places > 0 GROUP BY g.game, g.places
$$;

-- `p_open`: what the function above said of the player's country, as {"<game>": {"places": 1, "soft": [ids], "hard": [ids]}}.
CREATE FUNCTION harness.local_today(p_user uuid, p_open jsonb) RETURNS TABLE (game text, places integer)
LANGUAGE sql STABLE SET search_path = '' AS $$
  WITH today AS (SELECT (now() AT TIME ZONE 'UTC')::date AS day),
  dealt AS (
    SELECT o.key AS game, (o.value ->> 'places')::integer AS places, o.value -> 'soft' AS soft, CASE WHEN (t.day - date '2026-01-01') % 3 = 0 THEN o.value -> 'hard' ELSE '[]' END AS hard, a.items IS NOT NULL AS made,
           (SELECT count(*) FROM harness.local_desk_served s WHERE s.user_id = p_user AND s.day = t.day AND s.game = o.key
               AND (a.items IS NULL OR a.items @> jsonb_build_array(jsonb_build_object('id', s.question_id))))::integer AS n
      FROM jsonb_each(p_open) o CROSS JOIN today t LEFT JOIN public.daily_challenge_attempts a ON a.user_id = p_user AND a.challenge_type = o.key AND a.challenge_day = t.day)
  SELECT d.game, CASE WHEN d.made OR d.n >= d.places THEN least(d.n, d.places) ELSE d.n + (
      SELECT count(*) FROM (
        SELECT 1 FROM jsonb_array_elements_text(d.soft || d.hard) AS i (id)
         WHERE NOT EXISTS (SELECT 1 FROM harness.local_desk_served x WHERE x.user_id = p_user AND x.question_id = i.id::uuid)
           AND NOT EXISTS (SELECT 1 FROM public.daily_challenge_served_questions x WHERE x.user_id = p_user AND x.question_id = i.id::uuid)
         LIMIT d.places - d.n) AS could)::integer END
    FROM dealt d
$$;
REVOKE ALL ON FUNCTION harness.local_open_now(text), harness.local_today(uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION harness.local_open_now(text), harness.local_today(uuid, jsonb) TO service_role;
