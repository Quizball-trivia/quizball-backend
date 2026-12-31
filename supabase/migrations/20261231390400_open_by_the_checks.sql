-- The gate 'spot_check' opens a question by its checks alone, so it has to know exactly what those checks were about: a question
-- is open while everything a player reads of it, or is scored by, still is what was checked. A change closes it at once, and
-- only a check that covers what changed opens it again (harness.home-checks.ts). What a person took out stays out, on every
-- gate, until somebody brings it back. And no question is dealt from the desk's own shelf any more: it joins the bank first.
-- No switch and no gate is touched.
-- Locks: public.daily_home_items and harness.home_item_checks ACCESS EXCLUSIVE for as long as it takes to fill two thousand and
-- eight thousand rows (a second or two); no player reads either while the switches are off. It gives up after two seconds of
-- waiting and is run again.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

-- What a question of the bank is now, in four hashes. `v`: all of it: the words, the answers, the clue under it, the level, the
-- category, and in a line-up the score, the formation, and each man's place, number, position and face. The other three are its
-- parts that no check point looks at by itself: `w` every word in every language, `c` the clue (null: none), `r` all that is
-- neither words nor accepted answers. What the scripts note for themselves is no part of it.
CREATE FUNCTION harness.local_read(p_payload jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$ SELECT (p_payload - ARRAY['score_checked', 'verified']) || CASE WHEN p_payload ? 'verified' THEN jsonb_build_object('verified', p_payload -> 'verified' -> 'source') ELSE '{}' END $$;
CREATE FUNCTION harness.local_whole(p_question uuid) RETURNS text
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT md5(jsonb_build_array(q.prompt, harness.local_read(p.payload), q.explanation, q.difficulty, q.category_id)::text) FROM public.questions q JOIN public.question_payloads p ON p.question_id = q.id WHERE q.id = p_question
$$;
CREATE FUNCTION harness.local_parts(p_question uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT jsonb_build_object(
      'v', harness.local_whole(q.id),
      'c', CASE WHEN jsonb_typeof(q.explanation) = 'object' THEN md5(q.explanation::text) END,
      'w', md5(jsonb_build_array(q.prompt, CASE x.p ->> 'type'
             WHEN 'mcq_single' THEN x.p -> 'options'
             WHEN 'career_path' THEN jsonb_build_array(x.p -> 'clubs', x.p -> 'display_answer')
             WHEN 'missing_xi' THEN jsonb_build_array(x.p -> 'team', x.p -> 'opponent', x.p -> 'match_label', (SELECT jsonb_agg(s -> 'name' ORDER BY n) FROM jsonb_array_elements(x.list) WITH ORDINALITY AS a (s, n)))
             WHEN 'countdown_list' THEN jsonb_build_array(x.p -> 'prompt', (SELECT jsonb_agg(s -> 'display' ORDER BY n) FROM jsonb_array_elements(x.list) WITH ORDINALITY AS a (s, n))) END)::text),
      'r', md5((CASE x.p ->> 'type'
             WHEN 'mcq_single' THEN x.p - 'options'
             WHEN 'career_path' THEN x.p - ARRAY['clubs', 'display_answer', 'accepted_answers']
             WHEN 'missing_xi' THEN (x.p - ARRAY['team', 'opponent', 'match_label']) || jsonb_build_object('slots', (SELECT jsonb_agg(s - ARRAY['name', 'accepted_answers'] ORDER BY n) FROM jsonb_array_elements(x.list) WITH ORDINALITY AS a (s, n)))
             WHEN 'countdown_list' THEN (x.p - 'prompt') || jsonb_build_object('answer_groups', (SELECT jsonb_agg(s - ARRAY['display', 'accepted_answers'] ORDER BY n) FROM jsonb_array_elements(x.list) WITH ORDINALITY AS a (s, n)))
             ELSE x.p END)::text))
    FROM public.questions q JOIN public.question_payloads qp ON qp.question_id = q.id
    CROSS JOIN LATERAL (SELECT harness.local_read(qp.payload) AS p,
                               CASE WHEN jsonb_typeof(coalesce(qp.payload -> 'slots', qp.payload -> 'answer_groups')) = 'array' THEN coalesce(qp.payload -> 'slots', qp.payload -> 'answer_groups') ELSE '[]' END AS list) x
   WHERE q.id = p_question
$$;

-- What it was when the checks last passed. Null: they have not since this was written down, and 'spot_check' opens nothing.
ALTER TABLE public.daily_home_items ADD COLUMN checked jsonb;
-- What it was when somebody or a script checked this point. Null: a check by code, which looks at its own point alone, or one
-- from a server before this.
ALTER TABLE harness.home_item_checks ADD COLUMN covers jsonb;

-- What comes in ready was checked as it stands: the line's own questions, and those of the desk's shelf.
CREATE FUNCTION harness.home_item_as_checked() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  NEW.checked := harness.local_parts(NEW.question_id);
  RETURN NEW;
END $$;
CREATE TRIGGER home_item_as_checked BEFORE INSERT ON public.daily_home_items
  FOR EACH ROW WHEN (NEW.ready_at IS NOT NULL AND NEW.checked IS NULL) EXECUTE FUNCTION harness.home_item_as_checked();

-- What was there before counts when nobody has touched the question since. The questions of everybody (public) get their
-- `checked` from the first look of the morning, out of these checks.
UPDATE public.daily_home_items h SET checked = harness.local_parts(q.id)
  FROM public.questions q JOIN public.question_payloads p ON p.question_id = q.id
 WHERE q.id = h.question_id AND q.visibility = 'local' AND h.ready_at IS NOT NULL AND greatest(q.updated_at, p.updated_at) <= h.created_at;
WITH now AS MATERIALIZED (
  SELECT q.id, greatest(q.updated_at, p.updated_at) AS changed, harness.local_parts(q.id) AS parts FROM public.questions q JOIN public.question_payloads p ON p.question_id = q.id
   WHERE q.id IN (SELECT question_id FROM public.daily_home_items WHERE out_at IS NULL))
UPDATE harness.home_item_checks c SET covers = now.parts FROM now WHERE c.question_id = now.id AND c.passed AND c.checked_by <> 'code' AND c.checked_at >= now.changed;

-- Whether players of a country would get a question in a solo game, on this gate. It is in the bank, passed its checks and is not
-- taken out, and nobody's "no" or wish for a change stands: another person's "good" is no answer to it, only bringing it back is
-- (settled_at). Then the gate: on 'spot_check' it still is what was checked, and nobody doubts it; else a person said "good" of
-- the text it has now.
CREATE FUNCTION harness.local_item_open_at(p_game text, p_country text, p_question uuid, p_gate text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.daily_home_items h JOIN public.questions q ON q.id = h.question_id
                  WHERE h.challenge_type = p_game AND h.market = p_country AND h.question_id = p_question AND h.ready_at IS NOT NULL AND h.out_at IS NULL
                    AND q.status = 'published' AND (q.visibility = 'local' OR (q.visibility = 'public' AND q.ranked_eligible))
                    AND (p_gate <> 'spot_check' OR h.checked ->> 'v' = harness.local_whole(q.id)))
     AND NOT EXISTS (SELECT 1 FROM harness.content_marks m WHERE m.game = 'local-' || p_game AND m.shelf = 'home:' || p_country AND m.item_id = p_question::text AND m.mark = 'bad' AND m.settled_at IS NULL)
     AND CASE p_gate WHEN 'spot_check' THEN NOT harness.question_in_doubt(p_question)
           ELSE EXISTS (SELECT 1 FROM harness.content_marks m WHERE m.game = 'local-' || p_game AND m.shelf = 'home:' || p_country AND m.item_id = p_question::text AND m.mark = 'good' AND m.text_seen = harness.local_text_now(p_question)) END
$$;
-- THE one place that says it, on the gate the country has. Whoever shows or deals a question asks here.
CREATE OR REPLACE FUNCTION harness.local_item_open(p_game text, p_country text, p_question uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT harness.local_item_open_at(p_game, p_country, p_question, harness.local_gate(p_country)) $$;

-- Nothing is dealt from the shelf: an old server, which knows only that way, gives its players the world's set.
CREATE OR REPLACE FUNCTION harness.local_desk_approved(p_question uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT false $$;

-- As in 20261231390300, and never beside an import (scripts/desk-questions-import.ts), which may just be saying that one of these
-- failed a check: then it waits for the next round.
CREATE OR REPLACE FUNCTION harness.local_shelf_joins() RETURNS integer
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_ids uuid[];
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtext('local-desk-load')) THEN RETURN 0; END IF;
  WITH new AS (
    INSERT INTO public.questions (id, category_id, type, difficulty, status, prompt, visibility, ranked_eligible)
    SELECT d.id, k.id, 'mcq_single', d.difficulty, 'published', d.prompt, 'local', false
      FROM harness.local_desk_questions d JOIN public.categories k ON k.slug = 'local-football-' || d.country AND k.market_only
     WHERE d.state = 'ready' AND d.bank_question_id IS NULL AND harness.local_desk_whole(d.prompt, d.options)
       AND EXISTS (SELECT 1 FROM harness.local_desk_cards c WHERE c.challenge_type = d.game AND c.market = d.country AND c.question_id = d.id AND c.out_at IS NULL)
    ON CONFLICT (id) DO NOTHING RETURNING id)
  SELECT coalesce(array_agg(id), '{}') INTO v_ids FROM new;
  INSERT INTO public.question_payloads (question_id, payload) SELECT d.id, jsonb_build_object('type', 'mcq_single', 'options', d.options) FROM harness.local_desk_questions d WHERE d.id = ANY (v_ids);
  INSERT INTO public.daily_home_items (challenge_type, market, question_id, why, ready_at) SELECT d.game, d.country, d.id, d.why_local, now() FROM harness.local_desk_questions d WHERE d.id = ANY (v_ids)
  ON CONFLICT DO NOTHING;
  UPDATE harness.local_desk_questions SET bank_question_id = id WHERE id = ANY (v_ids);
  RETURN cardinality(v_ids);
END $$;

-- As in 20261231390300, without the shelf, and by all of the question.
CREATE OR REPLACE FUNCTION harness.local_plays(p_user uuid, p_game text, p_question uuid, p_version text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT harness.local_places(p_game) > 0
     AND coalesce(p_version = harness.local_whole(p_question), false)
     AND EXISTS (SELECT 1 FROM public.users u CROSS JOIN LATERAL (SELECT harness.local_desk_country(u.country) AS country) c
                  WHERE u.id = p_user AND c.country IS NOT NULL AND harness.local_country_on(c.country) AND harness.local_item_open(p_game, c.country, p_question))
$$;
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
    SELECT q.id, false AS on_shelf, q.category_id, k.name AS category_name, q.visibility = 'local' AS for_one_country, q.difficulty, q.prompt, q.explanation, p.payload
      FROM public.daily_home_items h JOIN public.questions q ON q.id = h.question_id AND q.status = 'published' JOIN public.question_payloads p ON p.question_id = q.id JOIN public.categories k ON k.id = q.category_id
     WHERE h.challenge_type = p_game AND h.market = v_country AND h.ready_at IS NOT NULL AND h.out_at IS NULL
  ), never_had AS MATERIALIZED (
    SELECT s.* FROM stock s
     WHERE s.id <> ALL (p_have) AND (s.difficulty <> 'hard' OR p_hard OR (v_day - date '2026-01-01') % 3 = 0)
       AND NOT EXISTS (SELECT 1 FROM harness.local_desk_served x WHERE x.user_id = p_user AND x.question_id = s.id)
       AND NOT EXISTS (SELECT 1 FROM public.daily_challenge_served_questions x WHERE x.user_id = p_user AND x.question_id = s.id)
     ORDER BY random()
  )
  -- Asked one after the other until there are enough.
  SELECT v_places, n.id, n.on_shelf, harness.local_whole(n.id), n.category_id, n.category_name, n.for_one_country, n.difficulty, n.prompt, n.explanation, n.payload
    FROM never_had n WHERE harness.local_item_open(p_game, v_country, n.id) LIMIT v_places + 10;
END $$;

DO $$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p WHERE p.pronamespace = 'harness'::regnamespace AND p.proname IN ('local_read', 'local_whole', 'local_parts', 'local_item_open_at', 'home_item_as_checked') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END $$;
