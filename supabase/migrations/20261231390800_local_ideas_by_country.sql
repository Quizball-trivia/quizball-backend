-- The local desk's ideas, one run a country: a bad run costs one country, and all of them get their turn. Off until
-- local_desk.ideas.by_country is true; then only a worker that knows it ('ideas:country') gets such a job.
-- Locks: harness.local_desk_jobs and harness.local_desk_ideas ACCESS EXCLUSIVE for a moment (a few hundred rows, no player reads them).
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE harness.local_desk_jobs DROP CONSTRAINT local_desk_jobs_idea_day_key;
CREATE UNIQUE INDEX local_desk_jobs_ideas_once ON harness.local_desk_jobs (idea_day, (coalesce(country, ''))) WHERE kind = 'local_ideas';

ALTER TABLE harness.local_desk_ideas
  ADD COLUMN kind text NOT NULL DEFAULT 'questions' CHECK (kind IN ('questions')),
  -- Which of its country's that morning it is, the best one first.
  ADD COLUMN place smallint NOT NULL DEFAULT 1 CHECK (place BETWEEN 1 AND 9),
  DROP CONSTRAINT local_desk_ideas_decline_reason_check,
  ADD CONSTRAINT local_desk_ideas_decline_reason_check CHECK (decline_reason IN ('club_history', 'wrong_timing', 'not_local', 'wrong_level', 'one_club', 'wrong_date'));

INSERT INTO harness.policies (key, value, note) VALUES
  ('local_desk.ideas.by_country', 'false', 'Local desk: the morning''s ideas are made country by country, for all of local-content.countries. Off: one run for the countries of local_desk.idea_countries.'),
  ('local_desk.ideas.every_day', '["ge", "tr"]', 'Local desk: the countries that get new ideas every morning. Each of the others gets them every second morning.'),
  ('local_desk.per_night', '20', 'Local desk: how many questions may be ordered a night in all.'),
  ('local_desk.per_country_night', '5', 'Local desk: how many questions may be ordered a night for one game of one country.')
ON CONFLICT (key) DO NOTHING;

CREATE FUNCTION harness.local_ideas_by_country() RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = 'local_desk.ideas.by_country'), false)
$$;

-- Whose turn it is. The others are two halves, a morning each.
CREATE FUNCTION harness.local_idea_countries(p_day date) RETURNS text[]
LANGUAGE sql STABLE SET search_path = '' AS $$
  WITH listed AS (SELECT c, n FROM jsonb_array_elements_text((SELECT value FROM harness.policies WHERE key = 'local-content.countries' AND jsonb_typeof(value) = 'array')) WITH ORDINALITY AS x (c, n)),
       daily AS (SELECT c FROM jsonb_array_elements_text((SELECT value FROM harness.policies WHERE key = 'local_desk.ideas.every_day' AND jsonb_typeof(value) = 'array')) AS c),
       turns AS (SELECT c, n, c IN (SELECT c FROM daily) AS every, row_number() OVER (PARTITION BY c IN (SELECT c FROM daily) ORDER BY n) AS nth, count(*) OVER (PARTITION BY c IN (SELECT c FROM daily)) AS many FROM listed)
  SELECT coalesce(array_agg(c ORDER BY every DESC, n), '{}') FROM turns WHERE every OR (2 * nth <= many + 1) = ((p_day - date '2026-01-01') % 2 = 0)
$$;

-- What players did with the questions of a country, by the order they came from (null: from no order), for the next ideas.
-- Money Drop has no "right": it counts when at least half of what was placed stood on the right answer.
CREATE FUNCTION harness.local_ideas_played(p_country text) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = '' AS $$
  WITH cards AS (SELECT DISTINCT question_id, order_id FROM harness.local_desk_cards WHERE market = p_country AND challenge_type = 'moneyDrop'),
  played AS (
    SELECT s.question_id, (st.state ->> 'kept')::numeric * 2 >= (SELECT sum(a::numeric) FROM jsonb_array_elements_text(st.state -> 'allocations') AS a) AS good
      FROM harness.local_desk_served s JOIN cards USING (question_id)
      JOIN public.daily_challenge_attempts t ON t.user_id = s.user_id AND t.challenge_type = 'moneyDrop' AND t.challenge_day = s.day
     CROSS JOIN LATERAL jsonb_array_elements(t.items) WITH ORDINALITY AS i (item, n)
     CROSS JOIN LATERAL (SELECT t.item_states -> (i.n - 1)::integer AS state) AS st
     WHERE s.game = 'moneyDrop' AND s.day > current_date - 45 AND i.item ->> 'id' = s.question_id::text AND st.state ->> 'cause' = 'answered'),
  said AS (SELECT g.item_id, count(*) AS n FROM public.game_reports g WHERE g.item_id IN (SELECT question_id::text FROM cards) AND g.created_at > now() - interval '45 days' GROUP BY 1),
  each AS (SELECT c.order_id, c.question_id, count(p.question_id) AS answered, count(*) FILTER (WHERE p.good) AS good, coalesce((SELECT n FROM said WHERE item_id = c.question_id::text), 0) AS reports
             FROM cards c LEFT JOIN played p USING (question_id) GROUP BY 1, 2),
  orders AS (SELECT o.topic, max(o.created_at) AS at, count(*) AS questions, sum(e.answered)::integer AS answered, sum(e.good)::integer AS good, sum(e.reports)::integer AS reports
               FROM each e LEFT JOIN harness.local_desk_orders o ON o.id = e.order_id GROUP BY e.order_id, o.topic HAVING sum(e.answered) > 0 OR sum(e.reports) > 0)
  SELECT coalesce(jsonb_agg(jsonb_build_object('topic', topic, 'questions', questions, 'answered', answered, 'good', good, 'reports', reports)), '[]') FROM (SELECT * FROM orders ORDER BY at DESC NULLS LAST LIMIT 30) AS x
$$;

-- As before, but for the ideas.
CREATE OR REPLACE FUNCTION harness.claim_local_desk_job(p_worker text, p_lease_seconds integer, p_games text[]) RETURNS SETOF harness.local_desk_jobs
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_local timestamp := now() AT TIME ZONE 'Asia/Tbilisi';
  -- Said by a worker that makes the ideas of one country in a run.
  v_country boolean := coalesce('ideas:country' = ANY (p_games), false);
  e record;
  j harness.local_desk_jobs;
BEGIN
  IF p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 30 AND 3600 THEN RAISE EXCEPTION 'lease must be 30..3600 seconds' USING ERRCODE = '22023'; END IF;
  -- While orders are off nothing is handed out, but a job whose worker stopped is still taken from it: whoever takes the desk
  -- back waits until none is running.
  IF harness.local_desk_orders_for() = 'off' AND NOT EXISTS (SELECT 1 FROM harness.local_desk_jobs WHERE status = 'running' AND lease_until < now()) THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('harness.claim_job'));

  -- Jobs whose worker stopped.
  FOR e IN SELECT id, order_id FROM harness.local_desk_jobs WHERE status = 'running' AND lease_until < now() ORDER BY order_id NULLS FIRST, id LOOP
    PERFORM 1 FROM harness.local_desk_orders WHERE id = e.order_id FOR UPDATE;
    UPDATE harness.local_desk_jobs
       SET status = CASE WHEN attempts < max_attempts THEN 'queued' ELSE 'failed' END, error = 'the worker stopped before finishing',
           finished_at = CASE WHEN attempts < max_attempts THEN NULL ELSE now() END, lease_owner = NULL, lease_token = NULL, lease_until = NULL
     WHERE id = e.id AND status = 'running' AND lease_until < now() RETURNING * INTO j;
    IF j.status = 'failed' THEN PERFORM harness.local_desk_gave_up(j.id, 'broken'); END IF;
  END LOOP;
  IF harness.local_desk_orders_for() = 'off' THEN RETURN; END IF;

  -- Yesterday's ideas come too late, and nobody waits longer than two days for an order.
  UPDATE harness.local_desk_jobs SET status = 'failed', error = 'its day is over', finished_at = now() WHERE kind = 'local_ideas' AND status = 'queued' AND idea_day < v_local::date;
  FOR e IN SELECT id FROM harness.local_desk_orders WHERE state IN ('queued', 'running') AND created_at < now() - interval '48 hours' ORDER BY id FOR UPDATE LOOP
    PERFORM harness.local_desk_end(e.id, 'waited');
  END LOOP;

  -- An idea nobody decided on for two days is about a morning that is over.
  UPDATE harness.local_desk_ideas SET status = 'expired' WHERE status = 'new' AND created_at < now() - interval '48 hours';

  IF harness.local_desk_shut() IS NOT NULL THEN RETURN; END IF;

  IF extract(hour FROM v_local) >= 7 THEN
    IF NOT harness.local_ideas_by_country() THEN
      INSERT INTO harness.local_desk_jobs (kind, agent_slug, game, idea_day) SELECT 'local_ideas', 'local-helper', 'moneyDrop', v_local::date WHERE 'moneyDrop' = ANY (p_games) ON CONFLICT DO NOTHING;
    ELSIF v_country THEN
      INSERT INTO harness.local_desk_jobs (kind, agent_slug, game, idea_day, country)
      SELECT 'local_ideas', 'local-helper', 'moneyDrop', v_local::date, c FROM unnest(harness.local_idea_countries(v_local::date)) AS c ON CONFLICT DO NOTHING;
    END IF;
  END IF;

  -- The order is taken before the job, as everywhere. An older server cancels the order alone: its jobs go here.
  FOR e IN
    SELECT c.id, c.order_id FROM harness.local_desk_jobs c JOIN harness.agents a ON a.slug = c.agent_slug
     WHERE c.status = 'queued' AND c.not_before <= now() AND a.status = 'active' AND c.game = ANY (p_games) AND (c.kind <> 'local_ideas' OR c.country IS NULL OR v_country)
     ORDER BY c.created_at LIMIT 20
  LOOP
    IF NOT harness.local_desk_goes_on(e.order_id) THEN CONTINUE; END IF;
    UPDATE harness.local_desk_jobs SET status = 'running', lease_owner = p_worker, lease_token = gen_random_uuid(), lease_until = now() + make_interval(secs => p_lease_seconds), lease_seconds = p_lease_seconds,
           attempts = attempts + 1, started_at = now(), run_id = NULL
     WHERE id = e.id AND status = 'queued' RETURNING * INTO j;
    CONTINUE WHEN NOT FOUND;
    RETURN NEXT j;
    RETURN;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION harness.local_desk_job_done(p_job uuid, p_token uuid, p_result jsonb) RETURNS text
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  j harness.local_desk_jobs;
  r harness.runs;
  q harness.local_desk_questions;
  b harness.local_desk_briefs;
  v_next text;
  v_input jsonb := '{}';
  v_right jsonb;
BEGIN
  IF NOT harness.local_desk_goes_on((SELECT order_id FROM harness.local_desk_jobs WHERE id = p_job)) THEN RETURN 'stale'; END IF;
  SELECT * INTO j FROM harness.local_desk_jobs WHERE id = p_job AND status = 'running' AND lease_token = p_token AND lease_until > now() FOR UPDATE;
  IF NOT FOUND THEN RETURN 'stale'; END IF;
  SELECT * INTO r FROM harness.runs WHERE id = j.run_id AND status = 'succeeded';
  IF NOT FOUND THEN RAISE EXCEPTION 'no finished run stands behind this result'; END IF;
  UPDATE harness.local_desk_jobs SET status = 'done', finished_at = now(), lease_owner = NULL, lease_token = NULL, lease_until = NULL, error = NULL WHERE id = p_job;

  IF j.kind = 'local_ideas' AND j.country IS NOT NULL THEN
    IF jsonb_array_length(p_result -> 'ideas') NOT BETWEEN 1 AND 3 THEN RAISE EXCEPTION 'a country has 1 to 3 ideas a morning'; END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_result -> 'ideas') AS i WHERE i ->> 'country' IS DISTINCT FROM j.country) THEN RAISE EXCEPTION 'an idea of another country'; END IF;
    UPDATE harness.local_desk_ideas SET status = 'expired' WHERE status = 'new' AND country = j.country;
    INSERT INTO harness.local_desk_ideas (status, day, country, prompt, plan, kind, place)
    SELECT 'new', j.idea_day, j.country, i ->> 'topic', i || jsonb_build_object('game', j.game), coalesce(i ->> 'kind', 'questions'), n FROM jsonb_array_elements(p_result -> 'ideas') WITH ORDINALITY AS x (i, n);
    RETURN 'ok';
  END IF;

  IF j.kind = 'local_ideas' THEN
    IF jsonb_array_length(p_result -> 'ideas') NOT BETWEEN 3 AND 5 THEN RAISE EXCEPTION 'a morning has 3 to 5 ideas'; END IF;
    UPDATE harness.local_desk_ideas SET status = 'expired' WHERE status = 'new';
    INSERT INTO harness.local_desk_ideas (status, day, country, prompt, plan)
    SELECT 'new', j.idea_day, i ->> 'country', i ->> 'topic', i || jsonb_build_object('game', j.game) FROM jsonb_array_elements(p_result -> 'ideas') AS i;
    RETURN 'ok';
  END IF;

  SELECT * INTO b FROM harness.local_desk_briefs WHERE id = j.brief_id;
  IF j.kind = 'local_write' THEN
    WITH added AS (
      INSERT INTO harness.local_desk_questions (brief_id, order_id, country, game, difficulty, prompt, options, why_local, writer_run, writer_maker, writer_model)
      SELECT b.id, b.order_id, b.country, b.game, w ->> 'difficulty', w -> 'prompt',
             (SELECT jsonb_agg(jsonb_build_object('id', gen_random_uuid(), 'text', o -> 'text', 'is_correct', (o ->> 'is_correct')::boolean) ORDER BY n) FROM jsonb_array_elements(w -> 'options') WITH ORDINALITY AS x (o, n)),
             w ->> 'why_local', r.id, r.provider, r.model
        FROM jsonb_array_elements(p_result -> 'questions') WITH ORDINALITY AS y (w, nth) WHERE nth <= b.wanted
      ON CONFLICT DO NOTHING
      RETURNING id)
    INSERT INTO harness.local_desk_jobs (kind, agent_slug, game, order_id, country, brief_id, question_id)
    SELECT 'local_check', 'local-checker', b.game, b.order_id, b.country, b.id, id FROM added;
    PERFORM harness.local_desk_settle(j.order_id);
    RETURN 'ok';
  END IF;

  SELECT * INTO q FROM harness.local_desk_questions WHERE id = j.question_id FOR UPDATE;
  IF j.kind IN ('local_check', 'local_prove', 'local_compare') THEN
    IF NOT (p_result ->> 'pass')::boolean THEN
      -- The words do not say it: another page is looked for, three times in all.
      IF j.kind = 'local_prove' AND q.checks < 3 THEN
        UPDATE harness.local_desk_questions SET proof = NULL, passage = NULL, updated_at = now() WHERE id = q.id;
        v_next := 'local_check'; v_input := jsonb_build_object('failed', p_result ->> 'note');
      ELSE
        UPDATE harness.local_desk_questions SET state = 'refused', refused_why = CASE j.kind WHEN 'local_prove' THEN 'page' ELSE coalesce(p_result ->> 'why', 'repeat') END,
               note = left(p_result ->> 'note', 600), updated_at = now() WHERE id = q.id;
      END IF;
    ELSIF j.kind = 'local_check' THEN
      UPDATE harness.local_desk_questions SET proof = p_result -> 'proof', passage = p_result ->> 'passage', checks = checks + 1, why_local = coalesce(p_result ->> 'why_local', why_local),
             checker_run = r.id, checker_maker = r.provider, checker_model = r.model, updated_at = now() WHERE id = q.id;
      IF (p_result -> 'proof') IS NULL THEN RAISE EXCEPTION 'a check passes only with its page'; END IF;
      v_next := 'local_prove';
    ELSIF j.kind = 'local_prove' THEN
      UPDATE harness.local_desk_questions SET prover_run = r.id, prover_maker = r.provider, prover_model = r.model, updated_at = now() WHERE id = q.id;
      v_next := 'local_compare';
    ELSE
      UPDATE harness.local_desk_questions SET state = 'checked', compared = (p_result ->> 'compared')::integer, comparer_run = r.id, comparer_maker = r.provider, comparer_model = r.model, updated_at = now() WHERE id = q.id;
      v_next := 'local_translate';
    END IF;
  ELSIF j.kind = 'local_translate' THEN
    -- The English and the right option are the checked ones; a translation only adds languages.
    UPDATE harness.local_desk_questions SET state = 'translated', translations = translations + 1,
           prompt = prompt || coalesce((SELECT jsonb_object_agg(l, t -> 'prompt') FROM jsonb_each(p_result -> 'texts') AS x (l, t) WHERE l <> 'en'), '{}'),
           options = (SELECT jsonb_agg(jsonb_set(o, '{text}', (o -> 'text') || coalesce((SELECT jsonb_object_agg(l, t -> 'options' -> (n::integer - 1)) FROM jsonb_each(p_result -> 'texts') AS x (l, t) WHERE l <> 'en'), '{}')) ORDER BY n)
                        FROM jsonb_array_elements(options) WITH ORDINALITY AS y (o, n)),
           translator_run = r.id, translator_maker = r.provider, translator_model = r.model, updated_at = now()
     WHERE id = q.id AND state = 'checked';
    v_next := 'local_read';
  ELSIF (p_result ->> 'pass')::boolean THEN
    UPDATE harness.local_desk_questions SET state = 'ready', reader_run = r.id, reader_maker = r.provider, reader_model = r.model, updated_at = now() WHERE id = q.id AND state = 'translated' RETURNING * INTO q;
    v_right := (SELECT o -> 'text' FROM jsonb_array_elements(q.options) AS o WHERE (o ->> 'is_correct')::boolean);
    INSERT INTO harness.local_desk_cards (challenge_type, market, question_id, order_id, difficulty, all_passed, preview_en, preview_ka, proof, checks)
    SELECT q.game, q.country, q.id, q.order_id, q.difficulty, true, seen.en, seen.ka,
           jsonb_build_object('quote', concat_ws(E'\n', q.proof ->> 'heading', q.proof ->> 'quote'), 'sourceTitle', q.proof ->> 'title', 'sourceUrl', q.proof ->> 'url'),
           jsonb_build_array(
             jsonb_build_object('key', 'a', 'state', 'passed', 'detail', format('%s found our answer in these words alone', q.prover_model)),
             jsonb_build_object('key', 'b', 'state', 'passed', 'detail', format('%s wrote it, %s answered it alone', q.writer_model, q.checker_model)),
             jsonb_build_object('key', 'c', 'state', 'passed', 'detail', q.why_local),
             jsonb_build_object('key', 'd', 'state', 'passed', 'detail', format('held against %s questions', q.compared)),
             jsonb_build_object('key', 'e', 'state', 'passed', 'detail', 'is a guess'),
             jsonb_build_object('key', 'f', 'state', 'passed', 'detail', format('%s translated it, %s read it', q.translator_model, q.reader_model)))
      FROM (SELECT jsonb_object_agg(l, jsonb_build_object('heading', CASE l WHEN 'ka' THEN 'ფულის წვეთი' ELSE 'Money Drop' END, 'prompt', q.prompt ->> l,
                     'options', (SELECT jsonb_agg(o -> 'text' ->> l ORDER BY n) FROM jsonb_array_elements(q.options) WITH ORDINALITY AS x (o, n)), 'expected', v_right ->> l)) AS by_lang
              FROM unnest(ARRAY['en', 'ka']) AS l) AS p, LATERAL (SELECT p.by_lang -> 'en' AS en, p.by_lang -> 'ka' AS ka) AS seen;
  ELSIF q.translations < 3 THEN
    UPDATE harness.local_desk_questions SET state = 'checked', updated_at = now() WHERE id = q.id AND state = 'translated';
    v_next := 'local_translate'; v_input := jsonb_build_object('problems', p_result -> 'problems');
  ELSE
    UPDATE harness.local_desk_questions SET state = 'refused', refused_why = 'language', note = left(p_result ->> 'problems', 600), updated_at = now() WHERE id = q.id AND state = 'translated';
  END IF;

  IF v_next IS NOT NULL THEN
    INSERT INTO harness.local_desk_jobs (kind, agent_slug, game, order_id, country, brief_id, question_id, input)
    VALUES (v_next, CASE v_next WHEN 'local_translate' THEN 'local-helper' ELSE 'local-checker' END, j.game, j.order_id, j.country, j.brief_id, j.question_id, v_input);
  END IF;
  PERFORM harness.local_desk_settle(j.order_id);
  RETURN 'ok';
END $$;

REVOKE ALL ON FUNCTION harness.local_ideas_by_country(), harness.local_idea_countries(date), harness.local_ideas_played(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION harness.local_ideas_by_country(), harness.local_idea_countries(date), harness.local_ideas_played(text) TO service_role;
NOTIFY pgrst, 'reload schema';
