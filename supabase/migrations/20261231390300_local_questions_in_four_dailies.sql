-- One draw for the solo games that deal questions of the player's own country: Money Drop, Career Path, Missing XI and
-- Countdown. It takes from the country's items in the bank (public.daily_home_items, those of everybody that are about the
-- country and those made for it alone) and from the desk's own shelf, asks harness.local_item_open for each, and gives a
-- player none they ever had in a daily. What stands ready on the shelf goes into the bank too, for its country alone, so it is
-- checked, reported and taken out like every other question. Nothing here is on: the switches and the places stay as they are, all of them off.
-- Locks: harness.local_desk_served and harness.local_desk_questions ACCESS EXCLUSIVE for a moment. No player reads or writes
-- either while the switches are off, and both are nearly empty. public.questions, question_payloads and daily_home_items ROW
-- EXCLUSIVE for at most a hundred new rows: nobody waits.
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

-- Which version of a question this is: all of it, every language and every answer. A game keeps it beside what it prepared.
CREATE FUNCTION harness.local_version(p_prompt jsonb, p_payload jsonb) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$ SELECT md5(p_prompt::text || p_payload::text) $$;

-- Whether this player may still be shown a question that was drawn for them, asked again when it is opened: it can be taken
-- out or be another one by then, or its country switched off. The country is the one of the player's profile now.
CREATE FUNCTION harness.local_plays(p_user uuid, p_game text, p_question uuid, p_version text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT harness.local_places(p_game) > 0
     AND coalesce(p_version = coalesce((SELECT harness.local_version(q.prompt, p.payload) FROM public.questions q JOIN public.question_payloads p ON p.question_id = q.id WHERE q.id = p_question),
                                       (SELECT harness.local_version(d.prompt, jsonb_build_object('type', 'mcq_single', 'options', d.options)) FROM harness.local_desk_questions d WHERE d.id = p_question AND d.bank_question_id IS NULL)), false)
     AND EXISTS (SELECT 1 FROM public.users u CROSS JOIN LATERAL (SELECT harness.local_desk_country(u.country) AS country) c
                  WHERE u.id = p_user AND c.country IS NOT NULL AND harness.local_country_on(c.country) AND harness.local_item_open(p_game, c.country, p_question))
$$;

-- What this player may get today in this game, none they ever had in a daily, and none of p_have, the world's set it goes into.
-- `places`: how many of them the day still has room for; a few more come along, for the game takes only what it can deal. A hard
-- one only every third day, unless p_hard: that set has a hard one itself. The question comes whole, out of the same look at the
-- database that asked whether it is open. `on_shelf`: it stands on the desk's own shelf, not in the bank.
-- What is taken has to be written down (harness.local_took) in the same transaction: it holds the player's lock.
CREATE FUNCTION harness.local_draw(p_user uuid, p_game text, p_have uuid[] DEFAULT '{}', p_hard boolean DEFAULT false)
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
CREATE FUNCTION harness.local_took(p_user uuid, p_game text, p_questions uuid[]) RETURNS void
LANGUAGE sql SET search_path = '' AS $$
  INSERT INTO harness.local_desk_served (user_id, question_id, day, game) SELECT p_user, q, (now() AT TIME ZONE 'UTC')::date, p_game FROM unnest(p_questions) AS q ON CONFLICT DO NOTHING
$$;

-- ── one memory ─────────────────────────────────────────────────────────────
-- Who had what in a daily is forgotten after sixty days, for an ordinary question. One that a country may be dealt never comes
-- twice, so of those it is kept, whichever draw dealt it. It writes down how far it has come, so what is kept is looked at once
-- and not every night, and it goes through a week of history at most: after nights without it, it catches up.
CREATE FUNCTION harness.forget_old_dailies() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  n integer;
  v_from timestamptz := coalesce((SELECT (value #>> '{}')::timestamptz FROM harness.policies WHERE key = 'dailies.forgotten_to'), (SELECT min(served_at) FROM public.daily_challenge_served_questions));
  v_to timestamptz := least(now() - interval '60 days', v_from + interval '7 days');
BEGIN
  IF v_from IS NULL OR v_to <= v_from THEN RETURN 0; END IF;
  DELETE FROM public.daily_challenge_served_questions s WHERE s.served_at >= v_from AND s.served_at < v_to AND NOT EXISTS (SELECT 1 FROM public.daily_home_items h WHERE h.question_id = s.question_id);
  GET DIAGNOSTICS n = ROW_COUNT;
  INSERT INTO harness.policies (key, value, note) VALUES ('dailies.forgotten_to', to_jsonb(v_to), 'Written by HQ itself: up to when the old history of the dailies is cleaned')
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
  RETURN n;
END $$;
DO $$
DECLARE
  v_job bigint;
BEGIN
  SELECT jobid INTO v_job FROM cron.job WHERE jobname = 'prune-daily-challenge-served-questions';
  IF v_job IS NOT NULL THEN PERFORM cron.unschedule(v_job); END IF;
END $$;
SELECT cron.schedule('prune-daily-challenge-served-questions', '20 2 * * *', 'SELECT harness.forget_old_dailies()');

-- ── the desk's own shelf joins the bank ────────────────────────────────────
-- For its country alone it may; for everybody still never.
CREATE OR REPLACE FUNCTION harness.local_desk_question_stays_out() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NEW.visibility <> 'local' AND EXISTS (SELECT 1 FROM harness.local_desk_questions d WHERE d.id = NEW.id) THEN
    RAISE EXCEPTION 'Question % is one of the local desk and stays out of the question bank', NEW.id USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;

-- Puts what stands ready on the shelf, with its card, into the bank under the same id: whoever had it, or said something of it,
-- had and said it of this one. The shelf keeps where it came from, and is closed for it: whatever becomes of it in the bank, it
-- never comes from here again.
CREATE FUNCTION harness.local_shelf_joins() RETURNS integer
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
SELECT harness.local_shelf_joins();

DO $$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p WHERE p.pronamespace = 'harness'::regnamespace AND p.proname IN ('local_places', 'local_version', 'local_plays', 'local_draw', 'local_took', 'forget_old_dailies', 'local_shelf_joins') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END $$;
