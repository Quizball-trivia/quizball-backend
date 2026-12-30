-- Local desk: the morning's ideas, orders, and the line that makes them. A desk question lives here and not in the question
-- bank, has a queue of its own that no older worker knows, and names its country from the order to the card. Nothing here
-- runs until local_desk.orders_on is set.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ── orders and ideas ───────────────────────────────────────────────────────
ALTER TABLE harness.local_desk_orders
  -- Made by the page for one press: the same press again is the same order.
  ADD COLUMN request_key uuid,
  ADD COLUMN idea_id uuid,
  ADD COLUMN built_count integer NOT NULL DEFAULT 0 CHECK (built_count BETWEEN 0 AND wanted),
  ADD COLUMN started_at timestamptz,
  ADD COLUMN finished_at timestamptz,
  DROP CONSTRAINT local_desk_orders_state_check,
  ADD CONSTRAINT local_desk_orders_state_check CHECK (state IN ('queued', 'running', 'done', 'failed', 'cancelled')),
  -- Only a game with a maker can be ordered.
  ADD CONSTRAINT local_desk_orders_has_maker CHECK (game = 'moneyDrop') NOT VALID,
  ADD CONSTRAINT local_desk_orders_country UNIQUE (id, market);
CREATE UNIQUE INDEX local_desk_orders_one_per_press ON harness.local_desk_orders (editor_id, request_key);
CREATE UNIQUE INDEX local_desk_orders_one_per_idea ON harness.local_desk_orders (idea_id);

ALTER TABLE harness.local_desk_ideas
  ALTER COLUMN editor_id DROP NOT NULL,
  ALTER COLUMN editor_name DROP NOT NULL,
  ADD COLUMN day date,
  ADD COLUMN country text CHECK (country ~ '^[a-z]{2,8}$'),
  ADD COLUMN decided_at timestamptz,
  ADD COLUMN decline_reason text CHECK (decline_reason IN ('club_history', 'wrong_timing', 'not_local', 'wrong_level')),
  DROP CONSTRAINT local_desk_ideas_status_check,
  ADD CONSTRAINT local_desk_ideas_status_check CHECK (status IN ('no_seat', 'planned', 'ordered', 'cancelled', 'new', 'declined', 'expired')),
  -- An idea of the morning's agent has a day, a country and a plan; who decided on it comes with the decision.
  ADD CONSTRAINT local_desk_ideas_of_the_agent CHECK (status NOT IN ('new', 'declined', 'expired') OR (day IS NOT NULL AND country IS NOT NULL AND plan IS NOT NULL));
CREATE INDEX idx_local_desk_ideas_new ON harness.local_desk_ideas (created_at DESC) WHERE status = 'new';

-- A card made for an order. Null: one of the bank, as before.
ALTER TABLE harness.local_desk_cards ADD COLUMN order_id uuid;

-- ── briefs, questions, jobs ────────────────────────────────────────────────
-- One round of writing. The country goes along by key, so nothing made for an order can be another country's.
CREATE TABLE harness.local_desk_briefs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL,
  country text NOT NULL,
  game text NOT NULL CHECK (game = 'moneyDrop'),
  round smallint NOT NULL CHECK (round BETWEEN 1 AND 3),
  wanted smallint NOT NULL CHECK (wanted BETWEEN 1 AND 5),
  difficulty text NOT NULL CHECK (difficulty IN ('easy', 'medium', 'hard', 'mixed')),
  topic text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (order_id, round),
  UNIQUE (id, order_id, country),
  FOREIGN KEY (order_id, country) REFERENCES harness.local_desk_orders (id, market)
);

CREATE FUNCTION harness.local_desk_whole(p_prompt jsonb, p_options jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT jsonb_array_length(p_options) = 4 AND NOT EXISTS (
    SELECT 1 FROM unnest(ARRAY['en', 'es', 'ka', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar']) AS l,
      LATERAL (SELECT p_prompt AS t UNION ALL SELECT o -> 'text' FROM jsonb_array_elements(p_options) AS o) AS texts
     WHERE coalesce(btrim(texts.t ->> l), '') = '')
$$;

CREATE TABLE harness.local_desk_questions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brief_id uuid NOT NULL,
  order_id uuid NOT NULL,
  country text NOT NULL,
  game text NOT NULL CHECK (game = 'moneyDrop'),
  difficulty text NOT NULL CHECK (difficulty IN ('easy', 'medium', 'hard')),
  -- 'ready' is a card on the desk. It is no status of the question bank, and nothing a player opens reads this table.
  state text NOT NULL DEFAULT 'written' CHECK (state IN ('written', 'checked', 'translated', 'ready', 'refused')),
  refused_why text CHECK (refused_why IN ('fact', 'page', 'level', 'country', 'repeat', 'dull', 'language', 'broken', 'cancelled')),
  note text CHECK (length(note) <= 600),
  prompt jsonb NOT NULL CHECK (jsonb_typeof(prompt) = 'object'),
  -- As the game keeps them: [{id, text: {en, ka, …}, is_correct}].
  options jsonb NOT NULL CHECK (jsonb_typeof(options) = 'array'),
  why_local text NOT NULL CHECK (length(btrim(why_local)) BETWEEN 1 AND 500),
  -- {url, title, quote}: the checker's page, on which code found the sentence.
  proof jsonb,
  -- How many questions it was held against.
  compared integer,
  translations smallint NOT NULL DEFAULT 0,
  -- Copied from the run the database started, never from what a model says of itself.
  writer_run uuid NOT NULL, writer_maker text NOT NULL, writer_model text NOT NULL,
  checker_run uuid, checker_maker text, checker_model text,
  translator_run uuid, translator_maker text, translator_model text,
  reader_run uuid, reader_maker text, reader_model text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (brief_id, order_id, country) REFERENCES harness.local_desk_briefs (id, order_id, country),
  UNIQUE (id, country),
  CONSTRAINT local_desk_questions_checked_by_another_maker CHECK (checker_maker <> writer_maker),
  CONSTRAINT local_desk_questions_read_by_another_maker CHECK (reader_maker <> translator_maker),
  CONSTRAINT local_desk_questions_refused CHECK ((state = 'refused') = (refused_why IS NOT NULL)),
  CONSTRAINT local_desk_questions_proof CHECK (proof IS NULL OR coalesce(proof ->> 'url' ~ '^https?://' AND length(proof ->> 'quote') BETWEEN 20 AND 1000, false)),
  CONSTRAINT local_desk_questions_checked CHECK (state NOT IN ('checked', 'translated', 'ready') OR (checker_run IS NOT NULL AND checker_maker IS NOT NULL AND proof IS NOT NULL AND compared IS NOT NULL)),
  CONSTRAINT local_desk_questions_ready CHECK (state <> 'ready' OR (translator_maker IS NOT NULL AND reader_run IS NOT NULL AND reader_maker IS NOT NULL AND harness.local_desk_whole(prompt, options)))
);
CREATE INDEX idx_local_desk_questions_order ON harness.local_desk_questions (order_id);
CREATE UNIQUE INDEX local_desk_questions_asked_once ON harness.local_desk_questions (lower(prompt ->> 'en')) WHERE state <> 'refused';

-- A queue of its own: harness.claim_job, which every older worker calls, does not know it.
CREATE TABLE harness.local_desk_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('local_ideas', 'local_write', 'local_check', 'local_translate', 'local_read')),
  agent_slug text NOT NULL REFERENCES harness.agents (slug),
  game text NOT NULL CHECK (game = 'moneyDrop'),
  idea_day date UNIQUE,
  order_id uuid,
  country text,
  brief_id uuid,
  question_id uuid,
  input jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled')),
  error text,
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 3,
  lease_owner text,
  lease_token uuid,
  lease_until timestamptz,
  not_before timestamptz NOT NULL DEFAULT now(),
  run_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  FOREIGN KEY (brief_id, order_id, country) REFERENCES harness.local_desk_briefs (id, order_id, country),
  FOREIGN KEY (question_id, country) REFERENCES harness.local_desk_questions (id, country),
  CONSTRAINT local_desk_jobs_target CHECK (CASE kind
    WHEN 'local_ideas' THEN idea_day IS NOT NULL AND order_id IS NULL
    WHEN 'local_write' THEN brief_id IS NOT NULL AND order_id IS NOT NULL AND country IS NOT NULL AND question_id IS NULL
    ELSE question_id IS NOT NULL AND brief_id IS NOT NULL AND order_id IS NOT NULL AND country IS NOT NULL END),
  CONSTRAINT local_desk_jobs_lease CHECK (status <> 'running' OR (lease_token IS NOT NULL AND lease_until IS NOT NULL))
);
CREATE UNIQUE INDEX local_desk_jobs_one_write_a_round ON harness.local_desk_jobs (brief_id) WHERE kind = 'local_write';
CREATE UNIQUE INDEX local_desk_jobs_one_live_a_question ON harness.local_desk_jobs (question_id) WHERE status IN ('queued', 'running');
CREATE INDEX idx_local_desk_jobs_live ON harness.local_desk_jobs (created_at) WHERE status IN ('queued', 'running');
CREATE INDEX idx_local_desk_jobs_order ON harness.local_desk_jobs (order_id);

-- ── the line ───────────────────────────────────────────────────────────────
-- Lock order everywhere: the order, then its jobs, then its questions.

CREATE FUNCTION harness.local_desk_open() RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT count(*) = 2 FROM harness.policies WHERE key IN ('local_desk.on', 'local_desk.orders_on') AND value = 'true'::jsonb
$$;

CREATE FUNCTION harness.local_desk_next_round(p_order uuid, p_wanted integer) RETURNS void
LANGUAGE sql SET search_path = '' AS $$
  WITH b AS (
    INSERT INTO harness.local_desk_briefs (order_id, country, game, round, wanted, difficulty, topic)
    SELECT o.id, o.market, o.game, (SELECT count(*) + 1 FROM harness.local_desk_briefs x WHERE x.order_id = o.id), p_wanted, o.difficulty, o.topic
      FROM harness.local_desk_orders o WHERE o.id = p_order
    RETURNING *)
  INSERT INTO harness.local_desk_jobs (kind, agent_slug, game, order_id, country, brief_id)
  SELECT 'local_write', 'local-helper', game, order_id, country, id FROM b
$$;

-- Whether the order is finished, or another round is worth it. The caller holds the order.
CREATE FUNCTION harness.local_desk_settle(p_order uuid) RETURNS void
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  o harness.local_desk_orders;
  v_ready integer;
  v_rounds integer;
BEGIN
  SELECT * INTO o FROM harness.local_desk_orders WHERE id = p_order FOR UPDATE;
  IF o.state NOT IN ('queued', 'running') THEN RETURN; END IF;
  SELECT count(*) INTO v_ready FROM harness.local_desk_questions WHERE order_id = p_order AND state = 'ready';
  UPDATE harness.local_desk_orders SET built_count = v_ready WHERE id = p_order;
  IF EXISTS (SELECT 1 FROM harness.local_desk_jobs WHERE order_id = p_order AND status IN ('queued', 'running')) THEN RETURN; END IF;
  SELECT count(*) INTO v_rounds FROM harness.local_desk_briefs WHERE order_id = p_order;
  IF v_ready < o.wanted AND v_rounds < 3 THEN
    PERFORM harness.local_desk_next_round(p_order, o.wanted - v_ready);
  ELSE
    UPDATE harness.local_desk_orders SET state = CASE WHEN v_ready > 0 THEN 'done' ELSE 'failed' END, finished_at = now() WHERE id = p_order;
  END IF;
END $$;

-- A job that will not be tried again. The caller holds the order.
CREATE FUNCTION harness.local_desk_gave_up(p_job uuid) RETURNS void
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  j harness.local_desk_jobs;
BEGIN
  SELECT * INTO j FROM harness.local_desk_jobs WHERE id = p_job;
  IF j.question_id IS NOT NULL THEN
    UPDATE harness.local_desk_questions SET state = 'refused', refused_why = CASE WHEN j.kind = 'local_check' THEN 'page' ELSE 'language' END, note = left(j.error, 600), updated_at = now()
     WHERE id = j.question_id AND state NOT IN ('ready', 'refused');
  END IF;
  IF j.order_id IS NOT NULL THEN PERFORM harness.local_desk_settle(j.order_id); END IF;
END $$;

-- The next desk job for a worker that can make one of p_games. Pause, the day's limit and the number of runs at once count
-- as they do for every other job; the morning's ideas are asked for here, once a day from seven o'clock in Georgia.
CREATE FUNCTION harness.claim_local_desk_job(p_worker text, p_lease_seconds integer, p_games text[]) RETURNS SETOF harness.local_desk_jobs
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  s harness.settings;
  v_local timestamp := now() AT TIME ZONE 'Asia/Tbilisi';
  e record;
  j harness.local_desk_jobs;
BEGIN
  IF p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 30 AND 3600 THEN RAISE EXCEPTION 'lease must be 30..3600 seconds' USING ERRCODE = '22023'; END IF;
  IF NOT harness.local_desk_open() THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('harness.claim_job'));

  -- Jobs whose worker stopped.
  FOR e IN SELECT id, order_id FROM harness.local_desk_jobs WHERE status = 'running' AND lease_until < now() ORDER BY order_id NULLS FIRST, id LOOP
    PERFORM 1 FROM harness.local_desk_orders WHERE id = e.order_id FOR UPDATE;
    UPDATE harness.local_desk_jobs
       SET status = CASE WHEN attempts < max_attempts THEN 'queued' ELSE 'failed' END, error = 'the worker stopped before finishing',
           finished_at = CASE WHEN attempts < max_attempts THEN NULL ELSE now() END, lease_owner = NULL, lease_token = NULL, lease_until = NULL
     WHERE id = e.id AND status = 'running' AND lease_until < now() RETURNING * INTO j;
    IF j.status = 'failed' THEN PERFORM harness.local_desk_gave_up(j.id); END IF;
  END LOOP;

  SELECT * INTO s FROM harness.settings WHERE id;
  IF s.paused OR coalesce((SELECT n FROM harness.daily_claims WHERE day = v_local::date), 0) >= s.daily_run_limit THEN RETURN; END IF;
  IF (SELECT count(*) FROM harness.jobs WHERE status = 'running')
     + (SELECT count(*) FROM harness.runs r WHERE r.status = 'running' AND r.started_at > now() - interval '15 minutes'
           AND NOT EXISTS (SELECT 1 FROM harness.jobs x WHERE x.id = r.job_id AND x.status = 'running'))
     >= s.max_concurrent_runs THEN RETURN; END IF;

  IF extract(hour FROM v_local) >= 7 AND 'moneyDrop' = ANY (p_games) THEN
    INSERT INTO harness.local_desk_jobs (kind, agent_slug, game, idea_day) VALUES ('local_ideas', 'local-helper', 'moneyDrop', v_local::date) ON CONFLICT (idea_day) DO NOTHING;
  END IF;

  -- The order is taken before the job, as everywhere; a cancel that came first leaves nothing to claim.
  FOR e IN
    SELECT c.id, c.order_id FROM harness.local_desk_jobs c JOIN harness.agents a ON a.slug = c.agent_slug
     WHERE c.status = 'queued' AND c.not_before <= now() AND a.status = 'active' AND c.game = ANY (p_games)
     ORDER BY c.created_at LIMIT 20
  LOOP
    PERFORM 1 FROM harness.local_desk_orders WHERE id = e.order_id FOR UPDATE;
    UPDATE harness.local_desk_jobs SET status = 'running', lease_owner = p_worker, lease_token = gen_random_uuid(), lease_until = now() + make_interval(secs => p_lease_seconds),
           attempts = attempts + 1, started_at = now(), run_id = NULL
     WHERE id = e.id AND status = 'queued' RETURNING * INTO j;
    CONTINUE WHEN NOT FOUND;
    INSERT INTO harness.daily_claims (day, n) VALUES (v_local::date, 1) ON CONFLICT (day) DO UPDATE SET n = harness.daily_claims.n + 1;
    RETURN NEXT j;
    RETURN;
  END LOOP;
END $$;

-- The run of a desk job. Its maker is the account's, and a check never starts on the maker whose work it checks. Null: the
-- job was cancelled or given to somebody else.
CREATE FUNCTION harness.start_local_desk_run(p_job uuid, p_token uuid, p_agent text, p_account text, p_provider text, p_model text, p_prompt_version text, p_worker text) RETURNS uuid
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  j harness.local_desk_jobs;
  q harness.local_desk_questions;
  v_maker text;
  v_id uuid;
BEGIN
  PERFORM 1 FROM harness.local_desk_orders WHERE id = (SELECT order_id FROM harness.local_desk_jobs WHERE id = p_job) FOR UPDATE;
  SELECT * INTO j FROM harness.local_desk_jobs WHERE id = p_job AND status = 'running' AND lease_token = p_token FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT provider INTO v_maker FROM harness.accounts WHERE id = p_account;
  IF v_maker IS DISTINCT FROM p_provider OR p_agent <> j.agent_slug THEN RAISE EXCEPTION 'account % is not of maker %, or % is not the agent of this job', p_account, p_provider, p_agent; END IF;
  SELECT * INTO q FROM harness.local_desk_questions WHERE id = j.question_id;
  IF (j.kind = 'local_check' AND v_maker = q.writer_maker) OR (j.kind = 'local_read' AND v_maker = q.translator_maker) THEN
    RAISE EXCEPTION '% must be done by another maker than %', j.kind, v_maker;
  END IF;
  INSERT INTO harness.runs (agent_slug, account_id, provider, model, prompt_version, worker) VALUES (p_agent, p_account, v_maker, p_model, p_prompt_version, p_worker) RETURNING id INTO v_id;
  UPDATE harness.local_desk_jobs SET run_id = v_id WHERE id = p_job;
  -- From here on the order has cost something: it counts for the night, also when it is cancelled.
  UPDATE harness.local_desk_orders SET state = 'running', started_at = coalesce(started_at, now()) WHERE id = j.order_id;
  RETURN v_id;
END $$;

-- What a step found. 'stale': the job was cancelled or lost its lease, and nothing is kept.
--   local_ideas      {ideas: [{country, count, difficulty, topic, title: {en, ka}, why: {en, ka}, examples: [{en, ka} x2]}]}
--   local_write      {questions: [{prompt, options: [{text, is_correct}], difficulty, why_local}]}
--   local_check      {pass, why?, note?, proof?: {url, title, quote}, compared?, why_local?}
--   local_translate  {texts: {ka: {prompt, options: [4]}, …}}
--   local_read       {pass, problems?: {ka: "…"}}
CREATE FUNCTION harness.local_desk_job_done(p_job uuid, p_token uuid, p_result jsonb) RETURNS text
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  j harness.local_desk_jobs;
  r harness.runs;
  q harness.local_desk_questions;
  b harness.local_desk_briefs;
  v_next text;
  v_right jsonb;
BEGIN
  PERFORM 1 FROM harness.local_desk_orders WHERE id = (SELECT order_id FROM harness.local_desk_jobs WHERE id = p_job) FOR UPDATE;
  SELECT * INTO j FROM harness.local_desk_jobs WHERE id = p_job AND status = 'running' AND lease_token = p_token FOR UPDATE;
  IF NOT FOUND THEN RETURN 'stale'; END IF;
  SELECT * INTO r FROM harness.runs WHERE id = j.run_id AND status = 'succeeded';
  IF NOT FOUND THEN RAISE EXCEPTION 'no finished run stands behind this result'; END IF;
  UPDATE harness.local_desk_jobs SET status = 'done', finished_at = now(), lease_owner = NULL, lease_token = NULL, lease_until = NULL, error = NULL WHERE id = p_job;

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
  IF j.kind = 'local_check' THEN
    IF (p_result ->> 'pass')::boolean THEN
      UPDATE harness.local_desk_questions SET state = 'checked', proof = p_result -> 'proof', compared = (p_result ->> 'compared')::integer, why_local = coalesce(p_result ->> 'why_local', why_local),
             checker_run = r.id, checker_maker = r.provider, checker_model = r.model, updated_at = now() WHERE id = q.id AND state = 'written';
      v_next := 'local_translate';
    ELSE
      UPDATE harness.local_desk_questions SET state = 'refused', refused_why = p_result ->> 'why', note = left(p_result ->> 'note', 600),
             checker_run = r.id, checker_maker = r.provider, checker_model = r.model, updated_at = now() WHERE id = q.id AND state = 'written';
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
           jsonb_build_object('quote', q.proof ->> 'quote', 'sourceTitle', q.proof ->> 'title', 'sourceUrl', q.proof ->> 'url'),
           jsonb_build_array(
             jsonb_build_object('key', 'a', 'state', 'passed', 'detail', 'a sentence of a page, found there by code'),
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
    v_next := 'local_translate';
  ELSE
    UPDATE harness.local_desk_questions SET state = 'refused', refused_why = 'language', note = left(p_result ->> 'problems', 600), updated_at = now() WHERE id = q.id AND state = 'translated';
  END IF;

  IF v_next IS NOT NULL THEN
    INSERT INTO harness.local_desk_jobs (kind, agent_slug, game, order_id, country, brief_id, question_id, input)
    VALUES (v_next, CASE v_next WHEN 'local_read' THEN 'local-checker' ELSE 'local-helper' END, j.game, j.order_id, j.country, j.brief_id, j.question_id,
            CASE WHEN j.kind = 'local_read' THEN jsonb_build_object('problems', p_result -> 'problems') ELSE '{}' END);
  END IF;
  PERFORM harness.local_desk_settle(j.order_id);
  RETURN 'ok';
END $$;

-- Back to the queue: 'defer' (no account now, counts as no try) or 'retry'. False: the job is not this worker's any more.
CREATE FUNCTION harness.local_desk_job_back(p_job uuid, p_token uuid, p_status text, p_error text, p_not_before timestamptz DEFAULT NULL, p_input jsonb DEFAULT NULL) RETURNS boolean
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  j harness.local_desk_jobs;
BEGIN
  IF p_status NOT IN ('defer', 'retry') THEN RAISE EXCEPTION 'status must be defer or retry' USING ERRCODE = '22023'; END IF;
  PERFORM 1 FROM harness.local_desk_orders WHERE id = (SELECT order_id FROM harness.local_desk_jobs WHERE id = p_job) FOR UPDATE;
  SELECT * INTO j FROM harness.local_desk_jobs WHERE id = p_job AND status = 'running' AND lease_token = p_token FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF p_status = 'defer' THEN
    UPDATE harness.daily_claims SET n = greatest(n - 1, 0) WHERE day = (j.started_at AT TIME ZONE 'Asia/Tbilisi')::date;
  END IF;
  UPDATE harness.local_desk_jobs
     SET status = CASE WHEN p_status = 'retry' AND attempts >= max_attempts THEN 'failed' ELSE 'queued' END,
         attempts = CASE WHEN p_status = 'defer' THEN greatest(attempts - 1, 0) ELSE attempts END,
         finished_at = CASE WHEN p_status = 'retry' AND attempts >= max_attempts THEN now() END,
         not_before = greatest(coalesce(p_not_before, now()), now() + interval '1 minute'),
         error = left(p_error, 2000), input = coalesce(p_input, input), lease_owner = NULL, lease_token = NULL, lease_until = NULL
   WHERE id = p_job RETURNING * INTO j;
  IF j.status = 'failed' THEN PERFORM harness.local_desk_gave_up(p_job); END IF;
  RETURN true;
END $$;

-- Stops an order and everything under way for it. An answer that comes later finds no job. Cards that are there stay.
CREATE FUNCTION harness.local_desk_cancel(p_order uuid) RETURNS text
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_state text;
BEGIN
  SELECT state INTO v_state FROM harness.local_desk_orders WHERE id = p_order FOR UPDATE;
  IF v_state IS NULL OR v_state NOT IN ('queued', 'running') THEN RETURN v_state; END IF;
  UPDATE harness.local_desk_orders SET state = 'cancelled', cancelled_at = now(), finished_at = now() WHERE id = p_order;
  UPDATE harness.local_desk_jobs SET status = 'cancelled', finished_at = now(), lease_owner = NULL, lease_token = NULL, lease_until = NULL WHERE order_id = p_order AND status IN ('queued', 'running');
  UPDATE harness.local_desk_questions SET state = 'refused', refused_why = 'cancelled', updated_at = now() WHERE order_id = p_order AND state NOT IN ('ready', 'refused');
  RETURN 'cancelled';
END $$;

-- ── who works on it ────────────────────────────────────────────────────────
-- Neither has a stand-in of the other maker.
INSERT INTO harness.agents (slug, name, team, description, provider, model, effort, primary_account, fallback_accounts, max_turns, timeout_ms)
SELECT 'local-helper', 'Local Helper', 'making', 'Suggests a few local ideas each morning, writes the questions an editor ordered and translates them. Every question is checked by an AI of another maker.',
       'claude', 'claude-opus-5-6', NULL, 'claude-premium-4', array_remove(ARRAY[primary_account] || fallback_accounts, 'claude-premium-4'), 40, 540000
  FROM harness.agents WHERE slug = 'answer-checker-claude'
ON CONFLICT (slug) DO UPDATE SET status = 'active';   -- paused by this migration's rollback
INSERT INTO harness.agents (slug, name, team, description, provider, model, effort, primary_account, fallback_accounts, max_turns, timeout_ms)
SELECT 'local-checker', 'Local Checker', 'checking', 'Answers every local question alone, without being told the right option, names the page that says it, and reads all its translations.',
       'codex', 'gpt-6.3-astra', 'medium', primary_account, fallback_accounts, 10, 540000
  FROM harness.agents WHERE slug = 'answer-checker-codex'
ON CONFLICT (slug) DO UPDATE SET status = 'active';
DO $$ BEGIN
  IF (SELECT count(*) FROM harness.agents WHERE slug IN ('local-helper', 'local-checker')) <> 2 THEN RAISE EXCEPTION 'answer-checker-claude or answer-checker-codex is not here, so the local desk has no accounts to start from'; END IF;
END $$;

INSERT INTO harness.policies (key, value, note) VALUES
  ('local_desk.idea_countries', '["ge", "tr"]', 'Local desk: the countries the morning''s ideas are about. Ideas are made only while local_desk.orders_on is on.')
ON CONFLICT (key) DO NOTHING;

-- ── security ───────────────────────────────────────────────────────────────
ALTER TABLE harness.local_desk_briefs ENABLE ROW LEVEL SECURITY;
ALTER TABLE harness.local_desk_questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE harness.local_desk_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.local_desk_briefs, harness.local_desk_questions, harness.local_desk_jobs FROM PUBLIC, anon, authenticated;
GRANT ALL ON harness.local_desk_briefs, harness.local_desk_questions, harness.local_desk_jobs TO service_role;
DO $$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p WHERE p.pronamespace = 'harness'::regnamespace
             AND p.proname IN ('local_desk_whole', 'local_desk_open', 'local_desk_next_round', 'local_desk_settle', 'local_desk_gave_up', 'claim_local_desk_job', 'start_local_desk_run', 'local_desk_job_done', 'local_desk_job_back', 'local_desk_cancel') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
