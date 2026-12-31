-- Questions for one country come from the ordinary line. An order of the local desk is a brief like any other, with the solo
-- game it is for; the same agents plan, write, check and translate it. Only its end is different: the question goes into the
-- bank as 'local', and with it the row that names its country and game and the card for whoever looks at it.
-- Locks: harness.briefs and harness.local_desk_orders ACCESS EXCLUSIVE for the new column and rule (both small, no player
-- reads them); public.categories ROW EXCLUSIVE for eleven new rows. Functions take none.
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

-- ── the order ──────────────────────────────────────────────────────────────
ALTER TABLE harness.briefs
  ADD COLUMN local_game text,
  -- An editor's subject and note together, with the country before them.
  DROP CONSTRAINT briefs_topic_check,
  ADD CONSTRAINT briefs_topic_check CHECK (length(topic) <= 800),
  ADD CONSTRAINT briefs_local_has_a_country CHECK (local_game IS NULL OR (local_game IN ('moneyDrop') AND market IS NOT NULL AND order_id IS NOT NULL));
COMMENT ON COLUMN harness.briefs.local_game IS 'Its questions are for the players of `market` alone, in this solo game (a daily''s own key). Null: for everybody.';

-- 'line': the ordinary line has it, and how far it is follows from its briefs. Nothing of the desk's own queue touches it.
ALTER TABLE harness.local_desk_orders
  DROP CONSTRAINT local_desk_orders_state_check,
  ADD CONSTRAINT local_desk_orders_state_check CHECK (state IN ('queued', 'running', 'done', 'failed', 'cancelled', 'line'));

-- ── its place in the bank ──────────────────────────────────────────────────
-- Every question has a category. These are switched off and of one country alone, so no list and no game offers them.
INSERT INTO public.categories (slug, name, is_active, market, market_only)
SELECT 'local-football-' || c.code,
       jsonb_build_object('en', 'Local football: ' || c.name, 'es', 'Fútbol local', 'ka', 'ადგილობრივი ფეხბურთი', 'tr', 'Yerel futbol', 'ru', 'Местный футбол', 'pt', 'Futebol local', 'de', 'Lokaler Fußball',
                          'fr', 'Football local', 'el', 'Τοπικό ποδόσφαιρο', 'it', 'Calcio locale', 'id', 'Sepak bola lokal', 'ar', 'كرة القدم المحلية'),
       false, c.code, true
  FROM (VALUES ('ge', 'Georgia'), ('tr', 'Turkey'), ('uk', 'United Kingdom'), ('de', 'Germany'), ('es', 'Spain'), ('it', 'Italy'), ('fr', 'France'), ('br', 'Brazil'), ('pt', 'Portugal'), ('ar', 'Argentina'), ('nl', 'Netherlands')) AS c (code, name)
 WHERE EXISTS (SELECT 1 FROM public.markets m WHERE m.code = c.code)
ON CONFLICT (slug) DO NOTHING;

-- ── who may get it ─────────────────────────────────────────────────────────
-- The gate of a country (policy local_desk.gate.<country>): 'spot_check' only when it says exactly that. Missing, unknown or
-- broken: a person has to say "good" first.
CREATE FUNCTION harness.local_gate(p_country text) RETURNS text
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT CASE WHEN EXISTS (SELECT 1 FROM harness.policies WHERE key = 'local_desk.gate.' || p_country AND value = '"spot_check"'::jsonb) THEN 'spot_check' ELSE 'wait_for_good' END
$$;

-- Whether somebody says of a question of the bank that it is wrong, and nobody has settled it: a doubt of the Question
-- Checker, the Quality Reader or the Doubt Checker, a player's report, a person's "bad".
CREATE FUNCTION harness.question_in_doubt(p_question uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM harness.question_watch w WHERE w.question_id = p_question AND w.doubts > 0)
      OR EXISTS (SELECT 1 FROM (VALUES ('ranked', 'bank'), ('daily-challenges', 'types')) AS s (game, shelf) WHERE
           EXISTS (SELECT 1 FROM harness.quality_readings r WHERE r.game = s.game AND r.shelf = s.shelf AND r.item_id = p_question::text AND r.doubt <> '' AND NOT r.gone)
        OR EXISTS (SELECT 1 FROM harness.doubt_checks c WHERE c.game = s.game AND c.shelf = s.shelf AND c.item_id = p_question::text AND c.state IN ('checking', 'wrong', 'person'))
        OR EXISTS (SELECT 1 FROM harness.report_items i WHERE i.game = s.game AND i.shelf = s.shelf AND i.item_id = p_question::text AND i.state <> 'fine' AND i.kinds && ARRAY['question_wrong', 'strange'])
        OR EXISTS (SELECT 1 FROM public.game_reports g WHERE g.game = s.game AND g.about = p_question::text AND g.kind = 'question_wrong' AND g.read_at IS NULL)
        OR EXISTS (SELECT 1 FROM harness.content_marks m WHERE m.game = s.game AND m.shelf = s.shelf AND m.item_id = p_question::text AND m.mark = 'bad' AND m.settled_at IS NULL))
$$;

-- THE one place that says whether players of a country may get a question in a solo game: whoever shows or deals one asks here.
-- It passed the ordinary checks, is in the bank and not taken out, for everybody or for this country; and then the gate:
-- a person's last word is "good", or, on spot_check, no person's last word is against it and nobody's doubt is open.
CREATE FUNCTION harness.local_item_open(p_game text, p_country text, p_question uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  WITH there AS (
    SELECT EXISTS (SELECT 1 FROM public.daily_home_items h JOIN public.questions q ON q.id = h.question_id
                    WHERE h.challenge_type = p_game AND h.market = p_country AND h.question_id = p_question AND h.ready_at IS NOT NULL AND h.out_at IS NULL
                      AND q.status = 'published' AND (q.visibility = 'local' OR (q.visibility = 'public' AND q.ranked_eligible)))
        OR EXISTS (SELECT 1 FROM harness.local_desk_questions d JOIN harness.local_desk_cards c ON c.question_id = d.id AND c.market = d.country AND c.challenge_type = d.game AND c.out_at IS NULL
                    WHERE d.id = p_question AND d.game = p_game AND d.country = p_country AND d.state = 'ready') AS yes),
  word AS (
    SELECT (SELECT m.mark FROM harness.content_marks m WHERE m.game = 'local-' || p_game AND m.shelf = 'home:' || p_country AND m.item_id = p_question::text ORDER BY m.marked_at DESC, m.mark LIMIT 1) AS last)
  SELECT there.yes AND CASE harness.local_gate(p_country)
           WHEN 'spot_check' THEN coalesce(word.last, 'good') = 'good' AND NOT harness.question_in_doubt(p_question)
           ELSE coalesce(word.last, '') = 'good' END
    FROM there, word
$$;

-- The draw of the desk's own shelf (20261231290000) asks there too.
CREATE OR REPLACE FUNCTION harness.local_desk_approved(p_question uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM harness.local_desk_questions q WHERE q.id = p_question AND harness.local_item_open(q.game, q.country, q.id))
$$;

-- ── the end of the line ────────────────────────────────────────────────────
-- As before for a question for everybody. One of a local brief is written as 'local', and once it is in the bank for good the
-- country, the game and the card come in the same step: it is never there without them.
CREATE OR REPLACE FUNCTION harness.publish_item(
  p_item uuid,
  p_version integer,
  p_status text,
  p_prompt jsonb,
  p_explanation jsonb,
  p_payload jsonb,
  p_created_by uuid DEFAULT NULL
)
RETURNS SETOF harness.items
LANGUAGE plpgsql
SET search_path = harness, public, pg_temp
AS $$
DECLARE
  it harness.items;
  b harness.briefs;
  v_local boolean;
  found text;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('draft', 'published') THEN
    RAISE EXCEPTION 'status must be draft or published' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO it FROM harness.items WHERE id = p_item FOR UPDATE;
  IF it.id IS NULL OR it.stage <> 'approved' OR it.version IS DISTINCT FROM p_version THEN RETURN; END IF;
  SELECT * INTO b FROM harness.briefs WHERE id = it.brief_id;
  v_local := b.local_game IS NOT NULL;

  -- The question carries its item's id. A draft with that id was left by a release that was cut off, maybe before the item
  -- was written anew: it gets the words that passed the checks. One that is in the game or was taken out stays as it is.
  INSERT INTO public.questions AS q (id, category_id, type, difficulty, status, prompt, explanation, created_by, visibility, ranked_eligible)
  VALUES (it.id, it.category_id, 'mcq_single', it.difficulty, 'draft', p_prompt, p_explanation, p_created_by, CASE WHEN v_local THEN 'local' ELSE 'public' END, NOT v_local)
  ON CONFLICT (id) DO UPDATE SET category_id = EXCLUDED.category_id, difficulty = EXCLUDED.difficulty, prompt = EXCLUDED.prompt, explanation = EXCLUDED.explanation
   WHERE q.status = 'draft';
  SELECT status INTO found FROM public.questions WHERE id = it.id FOR UPDATE;
  -- A local question never goes out as one for everybody, whatever stood there before.
  IF v_local AND NOT EXISTS (SELECT 1 FROM public.questions WHERE id = it.id AND visibility = 'local') THEN
    RAISE EXCEPTION 'question % was ordered for one country and stands in the bank for everybody', it.id USING ERRCODE = '42501';
  END IF;
  -- Also when its answers are missing: the words of a question that stays as it is get no answers from here.
  IF found = 'draft' THEN
    INSERT INTO public.question_payloads (question_id, payload) VALUES (it.id, p_payload)
    ON CONFLICT (question_id) DO UPDATE SET payload = EXCLUDED.payload;
  END IF;
  IF p_status = 'published' AND found = 'draft' THEN
    IF v_local THEN PERFORM harness.local_item_filed(it, b, p_prompt, p_payload); END IF;
    UPDATE public.questions SET status = 'published' WHERE id = it.id;
  END IF;

  RETURN QUERY SELECT * FROM harness.transition(
    it.id, 'approved', it.version,
    -- Taken out by a person: the item is not in the game either.
    CASE WHEN found = 'archived' THEN 'retired' WHEN p_status = 'published' OR found = 'published' THEN 'live' ELSE 'approved' END,
    jsonb_build_object('question_id', it.id));
END;
$$;

-- What goes with a local question: its country and game, ready because the line's checks are the checks, and the card a person
-- sees. The card says what was really done; that it is about the country is for the person to say.
CREATE FUNCTION harness.local_item_filed(it harness.items, b harness.briefs, p_prompt jsonb, p_payload jsonb) RETURNS void
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_about text := left(coalesce(nullif(btrim(regexp_replace(coalesce(b.topic, ''), '^For players in [^:]+: ', '')), ''), 'Ordered for this country'), 500);
  v_right jsonb := (SELECT o -> 'text' FROM jsonb_array_elements(p_payload -> 'options') AS o WHERE o -> 'is_correct' = 'true'::jsonb LIMIT 1);
  v_claim jsonb := (SELECT c FROM jsonb_array_elements(CASE jsonb_typeof(it.sources) WHEN 'array' THEN it.sources ELSE '[]' END) AS c WHERE jsonb_typeof(c -> 'sources') = 'array' AND jsonb_array_length(c -> 'sources') > 0 LIMIT 1);
  v_url text := coalesce(v_claim -> 'sources' ->> 0, '');
BEGIN
  INSERT INTO public.daily_home_items (challenge_type, market, question_id, why, ready_at) VALUES (b.local_game, b.market, it.id, v_about, now())
  ON CONFLICT DO NOTHING;
  INSERT INTO harness.local_desk_cards (challenge_type, market, question_id, order_id, difficulty, all_passed, preview_en, preview_ka, proof, checks)
  SELECT b.local_game, b.market, it.id, b.order_id, it.difficulty, true, p.by_lang -> 'en', p.by_lang -> 'ka',
         jsonb_build_object('quote', coalesce(v_claim ->> 'claim', ''), 'sourceTitle', coalesce(substring(v_url FROM '^https?://(?:www\.)?([^/]+)'), ''), 'sourceUrl', v_url, 'said', true),
         jsonb_build_array(
           jsonb_build_object('key', 'a', 'state', 'passed', 'detail', 'The Fact Checker looked it up on the web'),
           jsonb_build_object('key', 'b', 'state', 'passed', 'detail', 'Another AI than the writer checked it'),
           jsonb_build_object('key', 'c', 'state', 'passed', 'detail', 'Ordered for this country: ' || v_about),
           jsonb_build_object('key', 'd', 'state', 'passed', 'detail', 'Held against every question players are asked'),
           jsonb_build_object('key', 'e', 'state', 'passed', 'detail', 'is a guess'),
           jsonb_build_object('key', 'f', 'state', 'passed', 'detail', 'Written in 12 languages and checked'))
    FROM (SELECT jsonb_object_agg(l, jsonb_build_object('heading', CASE l WHEN 'ka' THEN 'ფულის წვეთი' ELSE 'Money Drop' END, 'prompt', p_prompt ->> l,
                   'options', (SELECT jsonb_agg(o -> 'text' ->> l ORDER BY n) FROM jsonb_array_elements(p_payload -> 'options') WITH ORDINALITY AS x (o, n)), 'expected', v_right ->> l)) AS by_lang
            FROM unnest(ARRAY['en', 'ka']) AS l) AS p
  ON CONFLICT DO NOTHING;
END $$;

DO $$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p WHERE p.pronamespace = 'harness'::regnamespace AND p.proname IN ('local_gate', 'question_in_doubt', 'local_item_open', 'local_item_filed') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
