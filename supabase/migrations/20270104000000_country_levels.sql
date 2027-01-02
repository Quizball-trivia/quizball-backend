-- A question can have another level in one country: a footballer hardly known to the world is no riddle where he played a hundred times
-- for the country. Until 30 players of that country have answered it, it is a guess by a rule, and HQ says so; then it is counted
-- (harness.labels.ts). Without a row the question's own level counts, as before.
SET LOCAL lock_timeout = '3s';

CREATE TABLE harness.home_levels (
  challenge_type text NOT NULL CHECK (challenge_type ~ '^[a-zA-Z]{1,40}$'),
  market         text NOT NULL CHECK (market ~ '^[a-z]{2,8}$'),
  question_id    uuid NOT NULL REFERENCES public.questions(id) ON DELETE CASCADE,
  level          text NOT NULL CHECK (level IN ('easy', 'medium', 'hard')),
  guess          boolean NOT NULL DEFAULT true,
  -- In words, for HQ: what the guess rests on, or how many solved it.
  why            text NOT NULL CHECK (length(btrim(why)) BETWEEN 1 AND 200),
  at             timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (market, challenge_type, question_id)
);
ALTER TABLE harness.home_levels ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.home_levels FROM PUBLIC, anon, authenticated;

CREATE FUNCTION harness.home_level(p_game text, p_country text, p_question uuid, p_own text) RETURNS text
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT coalesce((SELECT l.level FROM harness.home_levels l WHERE l.market = p_country AND l.challenge_type = p_game AND l.question_id = p_question), p_own)
$$;

INSERT INTO harness.policies (key, value, note) VALUES
  ('labels.countries', 'false', 'At midnight UTC count the level of a country''s own questions from its players'' answers, from 30 on.')
ON CONFLICT (key) DO NOTHING;

-- The three below are as they were, but for the level (harness.home_level).
CREATE OR REPLACE FUNCTION harness.local_draw(p_user uuid, p_game text, p_have uuid[] DEFAULT '{}', p_hard boolean DEFAULT false)
RETURNS TABLE (places integer, id uuid, on_shelf boolean, version text, category_id uuid, category_name jsonb, for_one_country boolean, difficulty text, prompt jsonb, explanation jsonb, payload jsonb)
LANGUAGE plpgsql SET search_path = '' AS $$
#variable_conflict use_column
DECLARE
  v_day date := (now() AT TIME ZONE 'UTC')::date;
  v_places integer := harness.local_places(p_game);
  v_country text := (SELECT harness.local_desk_country(u.country) FROM public.users u WHERE u.id = p_user);
BEGIN
  IF v_places < 1 OR v_country IS NULL OR NOT harness.local_country_on(v_country) THEN RETURN; END IF;
  -- Two tabs of one player: the second sees what the first took. (The key an older server takes for Money Drop.)
  PERFORM pg_advisory_xact_lock(hashtextextended('local-desk-draw:' || p_user, 0));
  v_places := v_places - (SELECT count(*) FROM harness.local_desk_served s WHERE s.user_id = p_user AND s.day = v_day AND s.game = p_game);
  IF v_places < 1 THEN RETURN; END IF;
  RETURN QUERY
  WITH stock AS (
    SELECT q.id, false AS on_shelf, q.category_id, k.name AS category_name, q.visibility = 'local' AS for_one_country, harness.home_level(p_game, v_country, q.id, q.difficulty) AS difficulty, q.prompt, q.explanation, p.payload
      FROM public.daily_home_items h JOIN public.questions q ON q.id = h.question_id AND q.status = 'published' JOIN public.question_payloads p ON p.question_id = q.id JOIN public.categories k ON k.id = q.category_id
     WHERE h.challenge_type = p_game AND h.market = v_country AND h.ready_at IS NOT NULL AND h.out_at IS NULL
  ), never_had AS MATERIALIZED (
    SELECT s.* FROM stock s LEFT JOIN harness.local_play_days(v_country, p_game, v_day) d ON d.question_id = s.id
     WHERE s.id <> ALL (p_have) AND (d.day IS NULL OR d.day = v_day) AND (s.difficulty <> 'hard' OR p_hard OR (v_day - date '2026-01-01') % 3 = 0)
       AND NOT EXISTS (SELECT 1 FROM harness.local_desk_served x WHERE x.user_id = p_user AND x.question_id = s.id)
       AND NOT EXISTS (SELECT 1 FROM public.daily_challenge_served_questions x WHERE x.user_id = p_user AND x.question_id = s.id)
     -- What was made for today comes first.
     ORDER BY d.day IS NULL, random()
  )
  -- Asked one after the other until there are enough.
  SELECT v_places, n.id, n.on_shelf, harness.local_whole(n.id), n.category_id, n.category_name, n.for_one_country, n.difficulty, n.prompt, n.explanation, n.payload
    FROM never_had n WHERE harness.local_item_open(p_game, v_country, n.id) LIMIT v_places + 10;
END $$;

CREATE OR REPLACE FUNCTION harness.local_open_now(p_country text, p_day date DEFAULT (now() AT TIME ZONE 'UTC')::date) RETURNS TABLE (game text, places integer, soft uuid[], hard uuid[], due uuid[])
LANGUAGE sql STABLE SET search_path = '' AS $$
  -- A Countdown is two rounds, whatever its settings say.
  WITH games AS (SELECT g.game, least(harness.local_places(g.game), g.most, coalesce((s.settings ->> g.count)::integer, 0)) AS places
                   FROM (VALUES ('moneyDrop', 'questionCount', 5), ('careerPath', 'questionCount', 5), ('missingXi', 'squadCount', 5), ('countdown', 'roundCount', 2)) AS g (game, count, most)
                   JOIN public.daily_challenge_configs s ON s.challenge_type = g.game AND s.is_active
                  WHERE harness.local_country_on(p_country))
  SELECT g.game, g.places, coalesce(array_agg(q.id) FILTER (WHERE q.difficulty <> 'hard'), '{}'), coalesce(array_agg(q.id) FILTER (WHERE q.difficulty = 'hard'), '{}'), coalesce(array_agg(q.id) FILTER (WHERE q.due), '{}')
    FROM games g LEFT JOIN LATERAL (
      SELECT q.id, harness.home_level(g.game, p_country, q.id, q.difficulty) AS difficulty, d.day IS NOT NULL AS due FROM public.daily_home_items h JOIN public.questions q ON q.id = h.question_id AND q.status = 'published' JOIN public.question_payloads p ON p.question_id = q.id
        LEFT JOIN harness.local_play_days(p_country, g.game, p_day) d ON d.question_id = q.id
       WHERE (d.day IS NULL OR d.day = p_day) AND h.challenge_type = g.game AND h.market = p_country AND h.ready_at IS NOT NULL AND h.out_at IS NULL
         -- What these two games leave out of their own accord.
         AND (g.game <> 'moneyDrop' OR coalesce(jsonb_typeof(p.payload -> 'image'), 'null') = 'null') AND (g.game <> 'missingXi' OR jsonb_typeof(p.payload -> 'verified') = 'object')
         AND harness.local_item_open(g.game, p_country, q.id)) q ON true
   WHERE g.places > 0 GROUP BY g.game, g.places
$$;

CREATE OR REPLACE FUNCTION harness.guest_questions(p_game text, p_country text, p_questions uuid[])
RETURNS TABLE (id uuid, version text, category_id uuid, category_name jsonb, for_one_country boolean, difficulty text, prompt jsonb, explanation jsonb, payload jsonb)
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT q.id, harness.local_whole(q.id), q.category_id, k.name, q.visibility = 'local', harness.home_level(p_game, p_country, q.id, q.difficulty), q.prompt, q.explanation, p.payload
    FROM unnest(p_questions) WITH ORDINALITY AS w (id, n) JOIN public.questions q ON q.id = w.id AND q.status = 'published' JOIN public.question_payloads p ON p.question_id = q.id JOIN public.categories k ON k.id = q.category_id
   WHERE harness.local_item_open(p_game, p_country, q.id) ORDER BY w.n
$$;
REVOKE ALL ON FUNCTION harness.home_level(text, text, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION harness.home_level(text, text, uuid, text) TO service_role;
NOTIFY pgrst, 'reload schema';
