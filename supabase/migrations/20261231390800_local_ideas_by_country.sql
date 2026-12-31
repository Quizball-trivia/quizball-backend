-- The local desk's ideas, one run a country: a bad run costs one country, and all of them get their turn. Off until
-- local_desk.ideas.by_country is true; then only a worker that knows it ('ideas:country') gets such a job. Which of the two ways a
-- morning has is written down when it begins and stays for that day; the switch counts for the next one.
-- Locks: harness.local_desk_jobs and harness.local_desk_ideas ACCESS EXCLUSIVE for a moment (a few hundred rows, no player reads them).
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE harness.local_desk_jobs DROP CONSTRAINT local_desk_jobs_idea_day_key;
CREATE UNIQUE INDEX local_desk_jobs_ideas_once ON harness.local_desk_jobs (idea_day, (coalesce(country, ''))) WHERE kind = 'local_ideas';

-- How many ideas a run threw away, and why: {"forbidden": 2, "club": 1}.
ALTER TABLE harness.local_desk_jobs ADD COLUMN dropped jsonb;

-- What a morning began as. 'all': one run for all of `countries`; 'country': one for each. Nothing of the other way does anything that day.
CREATE TABLE harness.local_idea_mornings (
  day date PRIMARY KEY,
  mode text NOT NULL CHECK (mode IN ('all', 'country')),
  countries text[] NOT NULL,
  began_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE harness.local_idea_mornings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.local_idea_mornings FROM PUBLIC, anon, authenticated;
GRANT ALL ON harness.local_idea_mornings TO service_role;
-- Mornings that had their job before this.
INSERT INTO harness.local_idea_mornings (day, mode, countries, began_at)
SELECT idea_day, 'all', ARRAY(SELECT jsonb_array_elements_text(value) FROM harness.policies WHERE key = 'local_desk.idea_countries' AND jsonb_typeof(value) = 'array'), created_at
  FROM harness.local_desk_jobs WHERE kind = 'local_ideas';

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

-- Begins a morning from seven o'clock in Georgia, once, while orders are open: which way, for whom, and its jobs. They are there
-- also when no worker can take them, so that somebody sees them wait.
CREATE FUNCTION harness.local_ideas_begin(p_now timestamptz DEFAULT now()) RETURNS void
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_local timestamp := p_now AT TIME ZONE 'Asia/Tbilisi';
  m harness.local_idea_mornings;
BEGIN
  IF extract(hour FROM v_local) < 7 OR harness.local_desk_orders_for() = 'off' THEN RETURN; END IF;
  INSERT INTO harness.local_idea_mornings (day, mode, countries, began_at)
  SELECT v_local::date, CASE WHEN by.country THEN 'country' ELSE 'all' END,
         CASE WHEN by.country THEN harness.local_idea_countries(v_local::date)
              ELSE ARRAY(SELECT jsonb_array_elements_text(value) FROM harness.policies WHERE key = 'local_desk.idea_countries' AND jsonb_typeof(value) = 'array') END, p_now
    FROM (SELECT harness.local_ideas_by_country() AS country) AS by
  ON CONFLICT (day) DO NOTHING RETURNING * INTO m;
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO harness.local_desk_jobs (kind, agent_slug, game, idea_day, country)
  SELECT 'local_ideas', 'local-helper', 'moneyDrop', m.day, c FROM unnest(CASE m.mode WHEN 'country' THEN m.countries ELSE ARRAY[NULL::text] END) AS c ON CONFLICT DO NOTHING;
END $$;

-- From noon on (two hours after a late beginning): whose ideas should be here and are not, and why. 'no_worker': none that runs can
-- make them. 'accounts', 'login': no AI account to do it. 'shut': HQ is paused or its runs are used up. 'tries': tried to the end.
-- 'waiting': being made, or waiting for its turn. 'none': the run for all of them brought nothing for this one.
CREATE FUNCTION harness.local_ideas_missing(p_now timestamptz DEFAULT now()) RETURNS TABLE (country text, why text)
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT c, CASE
      WHEN j.status = 'done' THEN 'none'
      WHEN j.error LIKE 'no proof of a subscription%' THEN 'login'
      WHEN j.error LIKE 'waiting for an account%' THEN 'accounts'
      WHEN j.status IN ('failed', 'cancelled') THEN 'tries'
      WHEN j.status = 'running' THEN 'waiting'
      WHEN NOT EXISTS (SELECT 1 FROM harness.worker_skills s WHERE s.skill = CASE m.mode WHEN 'country' THEN 'ideas:country' ELSE 'local_line:moneyDrop' END AND s.seen_at > p_now - interval '30 minutes') THEN 'no_worker'
      WHEN harness.local_desk_shut() IS NOT NULL THEN 'shut'
      ELSE 'waiting' END
    FROM harness.local_idea_mornings m CROSS JOIN LATERAL unnest(m.countries) AS c
    LEFT JOIN harness.local_desk_jobs j ON j.kind = 'local_ideas' AND j.idea_day = m.day AND j.country IS NOT DISTINCT FROM CASE m.mode WHEN 'country' THEN c END
   WHERE m.day = (p_now AT TIME ZONE 'Asia/Tbilisi')::date AND harness.local_desk_orders_for() <> 'off'
     AND p_now >= greatest((m.day + time '12:00') AT TIME ZONE 'Asia/Tbilisi', m.began_at + interval '2 hours') 
     AND NOT (coalesce(j.status, '') = 'done' AND (m.mode = 'country' OR EXISTS (SELECT 1 FROM harness.local_desk_ideas i WHERE i.day = m.day AND i.country = c AND i.status <> 'no_seat')))
   ORDER BY 1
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

-- Whether the ideas of a job are for today, and made in the way this morning began.
CREATE FUNCTION harness.local_ideas_counts(p_job harness.local_desk_jobs) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM harness.local_idea_mornings m WHERE m.day = p_job.idea_day AND m.day = (now() AT TIME ZONE 'Asia/Tbilisi')::date
                    AND CASE m.mode WHEN 'country' THEN p_job.country = ANY (m.countries) ELSE p_job.country IS NULL END)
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

  PERFORM harness.local_ideas_begin();
  IF harness.local_desk_shut() IS NOT NULL THEN RETURN; END IF;

  -- The order is taken before the job, as everywhere. An older server cancels the order alone: its jobs go here.
  FOR e IN
    SELECT c.id, c.order_id FROM harness.local_desk_jobs c JOIN harness.agents a ON a.slug = c.agent_slug
     WHERE c.status = 'queued' AND c.not_before <= now() AND a.status = 'active' AND c.game = ANY (p_games) AND (c.kind <> 'local_ideas' OR (harness.local_ideas_counts(c) AND (c.country IS NULL OR v_country)))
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
  v_asked text[];
BEGIN
  IF NOT harness.local_desk_goes_on((SELECT order_id FROM harness.local_desk_jobs WHERE id = p_job)) THEN RETURN 'stale'; END IF;
  SELECT * INTO j FROM harness.local_desk_jobs WHERE id = p_job AND status = 'running' AND lease_token = p_token AND lease_until > now() FOR UPDATE;
  IF NOT FOUND THEN RETURN 'stale'; END IF;
  SELECT * INTO r FROM harness.runs WHERE id = j.run_id AND status = 'succeeded';
  IF NOT FOUND THEN RAISE EXCEPTION 'no finished run stands behind this result'; END IF;
  -- Of another day, or of the way this morning did not begin with: it says nothing any more, and no idea goes for it.
  IF j.kind = 'local_ideas' AND NOT harness.local_ideas_counts(j) THEN
    UPDATE harness.local_desk_jobs SET status = 'cancelled', finished_at = now(), lease_owner = NULL, lease_token = NULL, lease_until = NULL, error = 'its morning is over, or began another way' WHERE id = p_job;
    RETURN 'stale';
  END IF;
  UPDATE harness.local_desk_jobs SET status = 'done', finished_at = now(), lease_owner = NULL, lease_token = NULL, lease_until = NULL, error = NULL, dropped = p_result -> 'dropped' WHERE id = p_job;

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
    -- Only the countries it was asked about, and of those the ones it brought something for: the others keep what they have.
    v_asked := (SELECT countries FROM harness.local_idea_mornings WHERE day = j.idea_day);
    UPDATE harness.local_desk_ideas SET status = 'expired' WHERE status = 'new' AND country = ANY (v_asked) AND country IN (SELECT i ->> 'country' FROM jsonb_array_elements(p_result -> 'ideas') AS i);
    INSERT INTO harness.local_desk_ideas (status, day, country, prompt, plan)
    SELECT 'new', j.idea_day, i ->> 'country', i ->> 'topic', i || jsonb_build_object('game', j.game) FROM jsonb_array_elements(p_result -> 'ideas') AS i WHERE i ->> 'country' = ANY (v_asked);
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

REVOKE ALL ON FUNCTION harness.local_ideas_by_country(), harness.local_idea_countries(date), harness.local_ideas_played(text), harness.local_ideas_begin(timestamptz), harness.local_ideas_missing(timestamptz), harness.local_ideas_counts(harness.local_desk_jobs) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION harness.local_ideas_by_country(), harness.local_idea_countries(date), harness.local_ideas_played(text), harness.local_ideas_begin(timestamptz), harness.local_ideas_missing(timestamptz), harness.local_ideas_counts(harness.local_desk_jobs) TO service_role;
NOTIFY pgrst, 'reload schema';
