-- One draw for the solo games that deal questions of the player's own country: Money Drop, Career Path, Missing XI and
-- Countdown. It takes from the country's items in the bank (public.daily_home_items, those of everybody that are about the
-- country and those made for it alone) and from the desk's own shelf, asks harness.local_item_open for each, and gives a
-- player none they ever had in a daily. Nothing here is on: the switches and the places stay as they are, all of them off.
-- Locks: harness.local_desk_served and harness.local_desk_questions ACCESS EXCLUSIVE for a moment. No player reads or writes
-- either while the switches are off, and both are nearly empty.
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

-- Who had what, now also of the bank: the reference to the desk's shelf goes, and the game is written beside it.
ALTER TABLE harness.local_desk_served
  DROP CONSTRAINT local_desk_served_question_id_fkey,
  ADD COLUMN game text NOT NULL DEFAULT 'moneyDrop';

-- How many of a day's questions of a game may be the country's own; 0 is off. The game by its daily's own key.
CREATE FUNCTION harness.local_places(p_game text) RETURNS integer
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT coalesce((SELECT CASE WHEN jsonb_typeof(value) = 'number' THEN greatest(0, least(5, floor((value #>> '{}')::numeric)))::integer END FROM harness.policies
                    WHERE key = 'local-content.places.' || CASE p_game WHEN 'moneyDrop' THEN 'money-drop' WHEN 'careerPath' THEN 'career-path' WHEN 'missingXi' THEN 'missing-xi' WHEN 'countdown' THEN 'countdown' END), 0)
$$;

-- Whether this player may still be shown a question that was drawn for them, asked again when it is opened: it can be taken
-- out, or its country switched off, after the day's set was made. The country is the one of the player's profile now.
CREATE FUNCTION harness.local_plays(p_user uuid, p_game text, p_question uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT harness.local_places(p_game) > 0 AND EXISTS (
    SELECT 1 FROM public.users u CROSS JOIN LATERAL (SELECT harness.local_desk_country(u.country) AS country) c
     WHERE u.id = p_user AND c.country IS NOT NULL AND harness.local_country_on(c.country) AND harness.local_item_open(p_game, c.country, p_question))
$$;

-- What this player gets today in this game, written down as theirs: at most p_most, however many places HQ set, and none of
-- p_have, the world's set it goes into. A hard one only every third day, unless p_hard: that set has a hard one itself. `on_shelf`: it stands on the desk's own shelf and comes whole; the others are read from the bank.
CREATE FUNCTION harness.local_draw(p_user uuid, p_game text, p_most integer, p_have uuid[] DEFAULT '{}', p_hard boolean DEFAULT false) RETURNS TABLE (id uuid, on_shelf boolean, difficulty text, prompt jsonb, options jsonb)
LANGUAGE plpgsql SET search_path = '' AS $$
#variable_conflict use_column
DECLARE
  v_day date := (now() AT TIME ZONE 'UTC')::date;
  v_places integer := least(harness.local_places(p_game), p_most);
  v_country text := (SELECT harness.local_desk_country(u.country) FROM public.users u WHERE u.id = p_user);
BEGIN
  IF v_places < 1 OR v_country IS NULL OR NOT harness.local_country_on(v_country) THEN RETURN; END IF;
  -- Two tabs of one player: the second sees what the first took. (The key an older server takes for Money Drop.)
  PERFORM pg_advisory_xact_lock(hashtextextended('local-desk-draw:' || p_user, 0));
  v_places := v_places - (SELECT count(*) FROM harness.local_desk_served s WHERE s.user_id = p_user AND s.day = v_day AND s.game = p_game);
  IF v_places < 1 THEN RETURN; END IF;
  RETURN QUERY
  WITH stock AS (
    SELECT h.question_id AS id, false AS on_shelf, q.difficulty
      FROM public.daily_home_items h JOIN public.questions q ON q.id = h.question_id AND q.status = 'published' JOIN public.question_payloads p ON p.question_id = q.id
     WHERE h.challenge_type = p_game AND h.market = v_country AND h.ready_at IS NOT NULL AND h.out_at IS NULL
       -- What the game itself never deals: Money Drop shows no picture, and a line-up needs its second source.
       AND NOT p.payload ? 'image' AND (p_game <> 'missingXi' OR p.payload ? 'verified')
    UNION ALL
    SELECT d.id, true, d.difficulty FROM harness.local_desk_questions d WHERE d.game = p_game AND d.country = v_country AND d.state = 'ready'
  ), never_had AS MATERIALIZED (
    SELECT s.* FROM stock s
     WHERE s.id <> ALL (p_have) AND (s.difficulty <> 'hard' OR p_hard OR (v_day - date '2026-01-01') % 3 = 0)
       AND NOT EXISTS (SELECT 1 FROM harness.local_desk_served x WHERE x.user_id = p_user AND x.question_id = s.id)
       AND NOT EXISTS (SELECT 1 FROM public.daily_challenge_served_questions x WHERE x.user_id = p_user AND x.question_id = s.id)
     ORDER BY random()
  ), mine AS MATERIALIZED (
    -- Asked one after the other until there are enough.
    SELECT n.* FROM never_had n WHERE harness.local_item_open(p_game, v_country, n.id) LIMIT v_places
  ), taken AS (
    INSERT INTO harness.local_desk_served (user_id, question_id, day, game) SELECT p_user, m.id, v_day, p_game FROM mine m RETURNING question_id)
  SELECT m.id, m.on_shelf, m.difficulty, d.prompt, d.options FROM mine m JOIN taken t ON t.question_id = m.id LEFT JOIN harness.local_desk_questions d ON m.on_shelf AND d.id = m.id;
END $$;

DO $$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p WHERE p.pronamespace = 'harness'::regnamespace AND p.proname IN ('local_places', 'local_plays', 'local_draw') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END $$;
