-- Undoes 20261231390400_open_by_the_checks.sql, after the rollback of 20261231390500. To take back this part alone, stop here.
-- First the players' switches off, every gate back to 'wait_for_good', and the servers of this release gone (the owner alone):
-- without this file 'spot_check' opens a question whose text was changed after its checks, and one person's "good" opens what
-- another one took out.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
CREATE OR REPLACE FUNCTION harness.local_item_open(p_game text, p_country text, p_question uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  WITH there AS (
    SELECT EXISTS (SELECT 1 FROM public.daily_home_items h JOIN public.questions q ON q.id = h.question_id
                    WHERE h.challenge_type = p_game AND h.market = p_country AND h.question_id = p_question AND h.ready_at IS NOT NULL AND h.out_at IS NULL
                      AND q.status = 'published' AND (q.visibility = 'local' OR (q.visibility = 'public' AND q.ranked_eligible)))
        -- On the desk's own shelf, and only there. One that went into the bank is closed here for good, also when it is deleted there.
        OR EXISTS (SELECT 1 FROM harness.local_desk_questions d JOIN harness.local_desk_cards c ON c.question_id = d.id AND c.market = d.country AND c.challenge_type = d.game AND c.out_at IS NULL
                    WHERE d.id = p_question AND d.game = p_game AND d.country = p_country AND d.state = 'ready' AND d.bank_question_id IS NULL) AS yes),
  word AS (
    SELECT (SELECT m.mark FROM harness.content_marks m WHERE m.game = 'local-' || p_game AND m.shelf = 'home:' || p_country AND m.item_id = p_question::text
               AND (m.mark <> 'good' OR m.text_seen = harness.local_text_now(p_question)) ORDER BY m.marked_at DESC, m.mark LIMIT 1) AS last)
  SELECT there.yes AND CASE harness.local_gate(p_country)
           WHEN 'spot_check' THEN coalesce(word.last, 'good') = 'good' AND NOT harness.question_in_doubt(p_question)
           ELSE coalesce(word.last, '') = 'good' END
    FROM there, word
$$;
CREATE OR REPLACE FUNCTION harness.local_desk_approved(p_question uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM harness.local_desk_questions q WHERE q.id = p_question AND harness.local_item_open(q.game, q.country, q.id))
$$;
CREATE OR REPLACE FUNCTION harness.local_plays(p_user uuid, p_game text, p_question uuid, p_version text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT harness.local_places(p_game) > 0
     AND coalesce(p_version = coalesce((SELECT harness.local_version(q.prompt, p.payload) FROM public.questions q JOIN public.question_payloads p ON p.question_id = q.id WHERE q.id = p_question),
                                       (SELECT harness.local_version(d.prompt, jsonb_build_object('type', 'mcq_single', 'options', d.options)) FROM harness.local_desk_questions d WHERE d.id = p_question AND d.bank_question_id IS NULL)), false)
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
    UNION ALL
    SELECT d.id, true, NULL, NULL, true, d.difficulty, d.prompt, NULL, jsonb_build_object('type', 'mcq_single', 'options', d.options)
      FROM harness.local_desk_questions d WHERE d.game = p_game AND d.country = v_country AND d.state = 'ready' AND d.bank_question_id IS NULL
  ), never_had AS MATERIALIZED (
    SELECT s.* FROM stock s
     WHERE s.id <> ALL (p_have) AND (s.difficulty <> 'hard' OR p_hard OR (v_day - date '2026-01-01') % 3 = 0)
       AND NOT EXISTS (SELECT 1 FROM harness.local_desk_served x WHERE x.user_id = p_user AND x.question_id = s.id)
       AND NOT EXISTS (SELECT 1 FROM public.daily_challenge_served_questions x WHERE x.user_id = p_user AND x.question_id = s.id)
     ORDER BY random()
  )
  -- Asked one after the other until there are enough.
  SELECT v_places, n.id, n.on_shelf, harness.local_version(n.prompt, n.payload), n.category_id, n.category_name, n.for_one_country, n.difficulty, n.prompt, n.explanation, n.payload
    FROM never_had n WHERE harness.local_item_open(p_game, v_country, n.id) LIMIT v_places + 10;
END $$;
CREATE OR REPLACE FUNCTION harness.local_shelf_joins() RETURNS integer
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_ids uuid[];
BEGIN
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
DROP FUNCTION harness.local_item_open_at(text, text, uuid, text);
DROP TRIGGER home_item_as_checked ON public.daily_home_items;
DROP FUNCTION harness.home_item_as_checked();
ALTER TABLE harness.home_item_checks DROP COLUMN covers;
ALTER TABLE public.daily_home_items DROP COLUMN checked;
DROP FUNCTION harness.local_parts(uuid), harness.local_whole(uuid), harness.local_read(jsonb);
DELETE FROM harness.policies WHERE key = 'home-checks.settled_on';
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231390400';
  END IF;
END $$;
COMMIT;
