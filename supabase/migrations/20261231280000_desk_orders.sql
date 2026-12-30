-- Local desk: the morning's ideas, orders, and the line that makes them. A desk question lives here and not in the question
-- bank, has a queue of its own that no older worker knows, and names its country from the order to the card. Nothing here
-- runs until local_desk.orders_on says "admins" or "editors".
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ── orders and ideas ───────────────────────────────────────────────────────
-- An order from before had nothing that worked on it: closed first, so no old row has to pass the new rules later.
UPDATE harness.local_desk_orders SET state = 'cancelled', cancelled_at = coalesce(cancelled_at, now()) WHERE state IN ('queued', 'running');
ALTER TABLE harness.local_desk_orders
  -- Made by the page for one press: the same press again is the same order.
  ADD COLUMN request_key uuid,
  ADD COLUMN idea_id uuid,
  -- What the editor says to the writer alone. `topic` is what the web is searched for; this never goes there.
  ADD COLUMN note text NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  ADD COLUMN built_count integer NOT NULL DEFAULT 0 CHECK (built_count BETWEEN 0 AND wanted),
  ADD COLUMN started_at timestamptz,
  ADD COLUMN finished_at timestamptz,
  -- Why it ended without the checks having decided: a fault of ours, or nobody free to do it for two days.
  ADD COLUMN ended_by text CHECK (ended_by IN ('fault', 'waited')),
  DROP CONSTRAINT local_desk_orders_state_check,
  ADD CONSTRAINT local_desk_orders_state_check CHECK (state IN ('queued', 'running', 'done', 'failed', 'cancelled')),
  -- Only a game with a maker can be ordered.
  ADD CONSTRAINT local_desk_orders_has_maker CHECK (game = 'moneyDrop') NOT VALID,
  -- An older server knows neither, and makes no job for an order: it can place none.
  ADD CONSTRAINT local_desk_orders_from_a_press CHECK (request_key IS NOT NULL OR idea_id IS NOT NULL) NOT VALID,
  ADD CONSTRAINT local_desk_orders_country UNIQUE (id, market);
CREATE UNIQUE INDEX local_desk_orders_one_per_press ON harness.local_desk_orders (editor_id, request_key);
CREATE UNIQUE INDEX local_desk_orders_one_per_idea ON harness.local_desk_orders (idea_id);

-- A press whose answer got lost and that a person has given up: from then on it can place nothing, however late it comes.
CREATE TABLE harness.local_desk_void_presses (
  editor_id uuid NOT NULL,
  request_key uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (editor_id, request_key)
);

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
  note text NOT NULL DEFAULT '',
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
  -- {url, title, quote, heading?}: the checker's page and the one sentence or table row as code found it there, a row with the
  -- line that heads its table. The next reader gets these words alone, and the card shows them. `passage`: what else the page
  -- says of it, for whoever looks whether the page takes it back.
  proof jsonb,
  passage text CHECK (length(passage) <= 20000),
  checks smallint NOT NULL DEFAULT 0,
  -- How many questions it was held against.
  compared integer,
  translations smallint NOT NULL DEFAULT 0,
  -- Copied from the run the database started, never from what a model says of itself.
  writer_run uuid NOT NULL, writer_maker text NOT NULL, writer_model text NOT NULL,
  checker_run uuid, checker_maker text, checker_model text,
  prover_run uuid, prover_maker text, prover_model text,
  comparer_run uuid, comparer_maker text, comparer_model text,
  translator_run uuid, translator_maker text, translator_model text,
  reader_run uuid, reader_maker text, reader_model text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (brief_id, order_id, country) REFERENCES harness.local_desk_briefs (id, order_id, country),
  UNIQUE (id, country),
  CONSTRAINT local_desk_questions_checked_by_another_maker CHECK (checker_maker <> writer_maker AND prover_maker <> writer_maker AND comparer_maker <> writer_maker),
  CONSTRAINT local_desk_questions_read_by_another_maker CHECK (reader_maker <> translator_maker),
  CONSTRAINT local_desk_questions_refused CHECK ((state = 'refused') = (refused_why IS NOT NULL)),
  CONSTRAINT local_desk_questions_proof CHECK (proof IS NULL OR coalesce(proof ->> 'url' ~ '^https?://' AND length(proof ->> 'quote') BETWEEN 20 AND 1000 AND position(proof ->> 'quote' IN passage) > 0 AND position(coalesce(proof ->> 'heading', '') IN passage) > 0, false)),
  CONSTRAINT local_desk_questions_checked CHECK (state NOT IN ('checked', 'translated', 'ready') OR (checker_maker IS NOT NULL AND prover_maker IS NOT NULL AND comparer_maker IS NOT NULL AND proof IS NOT NULL AND compared IS NOT NULL)),
  CONSTRAINT local_desk_questions_ready CHECK (state <> 'ready' OR (translator_maker IS NOT NULL AND reader_run IS NOT NULL AND reader_maker IS NOT NULL AND harness.local_desk_whole(prompt, options)))
);
CREATE INDEX idx_local_desk_questions_order ON harness.local_desk_questions (order_id);
CREATE UNIQUE INDEX local_desk_questions_asked_once ON harness.local_desk_questions (lower(prompt ->> 'en')) WHERE state <> 'refused';

-- A queue of its own: harness.claim_job, which every older worker calls, does not know it.
CREATE TABLE harness.local_desk_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('local_ideas', 'local_write', 'local_check', 'local_prove', 'local_compare', 'local_translate', 'local_read')),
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
  lease_seconds integer,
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

-- Who may see and place orders: 'off', 'admins' or 'editors' (admins too). Anything else, and nothing at all, is off: so is
-- the plain true an older server waits for, which therefore never opens.
CREATE FUNCTION harness.local_desk_orders_for() RETURNS text
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT coalesce((SELECT o.value #>> '{}' FROM harness.policies o JOIN harness.policies d ON d.key = 'local_desk.on' AND d.value = 'true'::jsonb
                    WHERE o.key = 'local_desk.orders_on' AND o.value IN ('"admins"'::jsonb, '"editors"'::jsonb)), 'off')
$$;

-- A press or an idea becomes an order with its first round, or the order it became before. The caller has looked at the
-- night's limits and at who is asking. {market, count, difficulty, topic, note?, key} or {idea, count?, difficulty?, note?}.
CREATE FUNCTION harness.local_desk_place(p_editor uuid, p_name text, p_order jsonb) RETURNS uuid
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  i harness.local_desk_ideas;
  o jsonb := p_order;
  v_id uuid;
BEGIN
  IF p_order ? 'idea' THEN
    SELECT * INTO i FROM harness.local_desk_ideas WHERE id = (p_order ->> 'idea')::uuid FOR UPDATE;
    IF i.status = 'ordered' THEN RETURN i.order_id; END IF;
    IF i.status IS DISTINCT FROM 'new' THEN RAISE EXCEPTION 'This idea is no longer open.' USING ERRCODE = 'P0002'; END IF;
    o := jsonb_build_object('market', i.country, 'count', coalesce(p_order -> 'count', i.plan -> 'count'), 'difficulty', coalesce(p_order ->> 'difficulty', i.plan ->> 'difficulty'), 'topic', i.plan ->> 'topic');
  ELSE
    SELECT id INTO v_id FROM harness.local_desk_orders WHERE editor_id = p_editor AND request_key = (p_order ->> 'key')::uuid;
    IF FOUND THEN RETURN v_id; END IF;
    IF EXISTS (SELECT 1 FROM harness.local_desk_void_presses WHERE editor_id = p_editor AND request_key = (p_order ->> 'key')::uuid) THEN
      RAISE EXCEPTION 'This press was given up already.' USING ERRCODE = 'P0002';
    END IF;
  END IF;
  INSERT INTO harness.local_desk_orders (name, game, market, wanted, difficulty, topic, note, night_day, editor_id, editor_name, request_key, idea_id)
  VALUES (format('%s · %s', o ->> 'market', o ->> 'count'), 'moneyDrop', o ->> 'market', (o ->> 'count')::integer, o ->> 'difficulty', left(o ->> 'topic', 500), left(coalesce(btrim(p_order ->> 'note'), ''), 500), (now() AT TIME ZONE 'Asia/Tbilisi')::date,
          p_editor, p_name, (p_order ->> 'key')::uuid, i.id) RETURNING id INTO v_id;
  IF i.id IS NOT NULL THEN
    UPDATE harness.local_desk_ideas SET status = 'ordered', order_id = v_id, editor_id = p_editor, editor_name = p_name, decided_at = now() WHERE id = i.id;
  END IF;
  PERFORM harness.local_desk_next_round(v_id, (o ->> 'count')::integer);
  RETURN v_id;
END $$;

-- What is known of a press: its order, and whether it was given up. Neither: it may still be on its way. Only looks: another
-- tab may be sending it at this moment.
CREATE FUNCTION harness.local_desk_press(p_editor uuid, p_key uuid) RETURNS TABLE (order_id uuid, given_up boolean)
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT (SELECT id FROM harness.local_desk_orders WHERE editor_id = p_editor AND request_key = p_key),
         EXISTS (SELECT 1 FROM harness.local_desk_void_presses WHERE editor_id = p_editor AND request_key = p_key)
$$;

-- A person gives a press up: nothing will ever come of it, or it had become an order already, which is said. The caller holds
-- the order lock, as whoever places an order does.
CREATE FUNCTION harness.local_desk_give_up_press(p_editor uuid, p_key uuid) RETURNS uuid
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_id uuid;
BEGIN
  SELECT id INTO v_id FROM harness.local_desk_orders WHERE editor_id = p_editor AND request_key = p_key;
  IF v_id IS NULL THEN INSERT INTO harness.local_desk_void_presses (editor_id, request_key) VALUES (p_editor, p_key) ON CONFLICT DO NOTHING; END IF;
  RETURN v_id;
END $$;

CREATE FUNCTION harness.local_desk_next_round(p_order uuid, p_wanted integer) RETURNS void
LANGUAGE sql SET search_path = '' AS $$
  WITH b AS (
    INSERT INTO harness.local_desk_briefs (order_id, country, game, round, wanted, difficulty, topic, note)
    SELECT o.id, o.market, o.game, (SELECT count(*) + 1 FROM harness.local_desk_briefs x WHERE x.order_id = o.id), p_wanted, o.difficulty, o.topic, o.note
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

-- Ends an order that the checks did not end: what is ready stays. The caller holds the order.
CREATE FUNCTION harness.local_desk_end(p_order uuid, p_by text) RETURNS void
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  UPDATE harness.local_desk_jobs SET status = 'cancelled', finished_at = now(), lease_owner = NULL, lease_token = NULL, lease_until = NULL WHERE order_id = p_order AND status IN ('queued', 'running');
  UPDATE harness.local_desk_questions SET state = 'refused', refused_why = 'broken', updated_at = now() WHERE order_id = p_order AND state NOT IN ('ready', 'refused');
  UPDATE harness.local_desk_orders o SET state = CASE WHEN r.n > 0 THEN 'done' ELSE 'failed' END, built_count = r.n, ended_by = p_by, finished_at = now()
    FROM (SELECT count(*)::integer AS n FROM harness.local_desk_questions WHERE order_id = p_order AND state = 'ready') AS r WHERE o.id = p_order;
END $$;

-- A job that will not be tried again. p_why: what the checks could not find, or 'broken' for a fault that says nothing about
-- the question. The caller holds the order.
CREATE FUNCTION harness.local_desk_gave_up(p_job uuid, p_why text) RETURNS void
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  j harness.local_desk_jobs;
BEGIN
  SELECT * INTO j FROM harness.local_desk_jobs WHERE id = p_job;
  IF j.kind = 'local_write' THEN PERFORM harness.local_desk_end(j.order_id, 'fault'); END IF;
  IF j.question_id IS NOT NULL THEN
    UPDATE harness.local_desk_questions SET state = 'refused', refused_why = p_why, note = left(j.error, 600), updated_at = now() WHERE id = j.question_id AND state NOT IN ('ready', 'refused');
    PERFORM harness.local_desk_settle(j.order_id);
  END IF;
END $$;

-- Takes the order (none: the morning's ideas) and says whether its work goes on. If it was cancelled its jobs go too.
CREATE FUNCTION harness.local_desk_goes_on(p_order uuid) RETURNS boolean
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_state text;
BEGIN
  IF p_order IS NULL THEN RETURN true; END IF;
  SELECT state INTO v_state FROM harness.local_desk_orders WHERE id = p_order FOR UPDATE;
  IF v_state IN ('queued', 'running') THEN RETURN true; END IF;
  UPDATE harness.local_desk_jobs SET status = 'cancelled', finished_at = now(), lease_owner = NULL, lease_token = NULL, lease_until = NULL WHERE order_id = p_order AND status IN ('queued', 'running');
  UPDATE harness.local_desk_questions SET state = 'refused', refused_why = 'cancelled', updated_at = now() WHERE order_id = p_order AND state NOT IN ('ready', 'refused');
  RETURN false;
END $$;

-- Why no desk run may start now; null when one may. What the ordinary queue asks when it hands out a job, asked here again
-- before every run. The caller holds the claim lock, so nobody else takes the last place meanwhile.
CREATE FUNCTION harness.local_desk_shut() RETURNS text
LANGUAGE sql VOLATILE SET search_path = '' AS $$
  SELECT CASE
    WHEN harness.local_desk_orders_for() = 'off' THEN 'orders are off'
    WHEN s.paused THEN 'the harness is paused'
    WHEN coalesce((SELECT n FROM harness.daily_claims WHERE day = (now() AT TIME ZONE 'Asia/Tbilisi')::date), 0) >= s.daily_run_limit THEN 'the runs of the day are used up'
    WHEN (SELECT count(*) FROM harness.jobs WHERE status = 'running')
       + (SELECT count(*) FROM harness.runs r WHERE r.status = 'running' AND r.started_at > now() - interval '15 minutes'
             AND NOT EXISTS (SELECT 1 FROM harness.jobs x WHERE x.id = r.job_id AND x.status = 'running')) >= s.max_concurrent_runs THEN 'as many runs as may be are under way'
  END FROM harness.settings s WHERE s.id
$$;

-- The next desk job for a worker that can make one of p_games. Pause, the day's limit and the number of runs at once hold as
-- for every other job; the day's count goes up when a run starts, so a job that only waits costs nothing and a call that was
-- made is never given back. The morning's ideas are asked for here, once a day from seven o'clock in Georgia.
CREATE FUNCTION harness.claim_local_desk_job(p_worker text, p_lease_seconds integer, p_games text[]) RETURNS SETOF harness.local_desk_jobs
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_local timestamp := now() AT TIME ZONE 'Asia/Tbilisi';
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

  IF harness.local_desk_shut() IS NOT NULL THEN RETURN; END IF;

  IF extract(hour FROM v_local) >= 7 AND 'moneyDrop' = ANY (p_games) THEN
    INSERT INTO harness.local_desk_jobs (kind, agent_slug, game, idea_day) VALUES ('local_ideas', 'local-helper', 'moneyDrop', v_local::date) ON CONFLICT (idea_day) DO NOTHING;
  END IF;

  -- The order is taken before the job, as everywhere. An older server cancels the order alone: its jobs go here.
  FOR e IN
    SELECT c.id, c.order_id FROM harness.local_desk_jobs c JOIN harness.agents a ON a.slug = c.agent_slug
     WHERE c.status = 'queued' AND c.not_before <= now() AND a.status = 'active' AND c.game = ANY (p_games)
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

-- The run of a desk job. Its maker is the account's, a check never starts on the maker whose work it checks, and a seat takes
-- no more runs at once than for any other job (harness.start_run). Every run asks for the limits and begins the lease anew: a
-- job may have two. 'desk waits: …': not now. Null: the job was cancelled, ran out of its lease or was given to somebody else.
CREATE FUNCTION harness.start_local_desk_run(p_job uuid, p_token uuid, p_agent text, p_account text, p_provider text, p_model text, p_prompt_version text, p_worker text) RETURNS uuid
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  j harness.local_desk_jobs;
  q harness.local_desk_questions;
  v_maker text;
  v_max integer;
  v_shut text;
  v_id uuid;
BEGIN
  -- The claim lock before the order, as where jobs are handed out.
  PERFORM pg_advisory_xact_lock(hashtext('harness.claim_job'));
  IF NOT harness.local_desk_goes_on((SELECT order_id FROM harness.local_desk_jobs WHERE id = p_job)) THEN RETURN NULL; END IF;
  SELECT * INTO j FROM harness.local_desk_jobs WHERE id = p_job AND status = 'running' AND lease_token = p_token AND lease_until > now() FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  v_shut := coalesce(harness.local_desk_shut(), (SELECT 'its agent is paused' FROM harness.agents WHERE slug = j.agent_slug AND status <> 'active'));
  IF v_shut IS NOT NULL THEN RAISE EXCEPTION 'desk waits: %', v_shut USING ERRCODE = 'P0001'; END IF;
  SELECT provider, max_parallel INTO v_maker, v_max FROM harness.accounts WHERE id = p_account FOR UPDATE;
  IF v_maker IS DISTINCT FROM p_provider OR p_agent <> j.agent_slug THEN RAISE EXCEPTION 'account % is not of maker %, or % is not the agent of this job', p_account, p_provider, p_agent; END IF;
  SELECT * INTO q FROM harness.local_desk_questions WHERE id = j.question_id;
  IF (j.kind IN ('local_check', 'local_prove', 'local_compare') AND v_maker = q.writer_maker) OR (j.kind = 'local_read' AND v_maker = q.translator_maker) THEN
    RAISE EXCEPTION '% must be done by another maker than %', j.kind, v_maker;
  END IF;
  IF v_max IS NOT NULL AND (SELECT count(*) FROM harness.runs WHERE account_id = p_account AND status = 'running' AND started_at > now() - interval '15 minutes') >= v_max THEN
    RAISE EXCEPTION 'seat full: %', p_account USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO harness.runs (agent_slug, account_id, provider, model, prompt_version, worker) VALUES (p_agent, p_account, v_maker, p_model, p_prompt_version, p_worker) RETURNING id INTO v_id;
  UPDATE harness.local_desk_jobs SET run_id = v_id, lease_until = now() + make_interval(secs => lease_seconds) WHERE id = p_job;
  INSERT INTO harness.daily_claims (day, n) VALUES ((now() AT TIME ZONE 'Asia/Tbilisi')::date, 1) ON CONFLICT (day) DO UPDATE SET n = harness.daily_claims.n + 1;
  -- From here on the order has cost something: it counts for the night, also when it is cancelled.
  UPDATE harness.local_desk_orders SET state = 'running', started_at = coalesce(started_at, now()) WHERE id = j.order_id;
  RETURN v_id;
END $$;

-- What a step found. 'stale': the job was cancelled or lost its lease, and nothing is kept.
--   local_ideas      {ideas: [{country, count, difficulty, topic, title: {en, ka}, why: {en, ka}, examples: [{en, ka} x2]}]}
--   local_write      {questions: [{prompt, options: [{text, is_correct}], difficulty, why_local}]}
--   local_check      {pass, why?, note?, proof?: {url, title, quote, heading?}, passage?, why_local?}: answered without knowing our answer
--   local_prove      {pass, note?}: the right option found in the quote alone, as it stands in the proof
--   local_compare    {pass, why?, note?, compared}: asked before ('repeat'), or taken back elsewhere on the page ('fact')?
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
  v_input jsonb := '{}';
  v_right jsonb;
BEGIN
  IF NOT harness.local_desk_goes_on((SELECT order_id FROM harness.local_desk_jobs WHERE id = p_job)) THEN RETURN 'stale'; END IF;
  SELECT * INTO j FROM harness.local_desk_jobs WHERE id = p_job AND status = 'running' AND lease_token = p_token AND lease_until > now() FOR UPDATE;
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

-- Back to the queue. A job that started no run was only waiting and loses no try, nor does one whose run went well and that
-- waits ('waits') before its next; any other has used one, whatever it says. p_why: what is missing when this was the last try. False: the job is not this worker's any more.
CREATE FUNCTION harness.local_desk_job_back(p_job uuid, p_token uuid, p_error text, p_why text DEFAULT 'broken', p_not_before timestamptz DEFAULT NULL, p_input jsonb DEFAULT NULL) RETURNS boolean
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  j harness.local_desk_jobs;
  v_waits boolean;
BEGIN
  PERFORM 1 FROM harness.local_desk_orders WHERE id = (SELECT order_id FROM harness.local_desk_jobs WHERE id = p_job) FOR UPDATE;
  SELECT * INTO j FROM harness.local_desk_jobs WHERE id = p_job AND status = 'running' AND lease_token = p_token AND lease_until > now() FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  v_waits := j.run_id IS NULL OR (p_why = 'waits' AND EXISTS (SELECT 1 FROM harness.runs WHERE id = j.run_id AND status = 'succeeded'));
  UPDATE harness.local_desk_jobs
     SET status = CASE WHEN NOT v_waits AND attempts >= max_attempts THEN 'failed' ELSE 'queued' END,
         attempts = CASE WHEN v_waits THEN greatest(attempts - 1, 0) ELSE attempts END,
         finished_at = CASE WHEN NOT v_waits AND attempts >= max_attempts THEN now() END,
         not_before = greatest(coalesce(p_not_before, now()), now() + interval '1 minute'),
         error = left(p_error, 2000), input = coalesce(p_input, input), lease_owner = NULL, lease_token = NULL, lease_until = NULL
   WHERE id = p_job RETURNING * INTO j;
  IF j.status = 'failed' THEN PERFORM harness.local_desk_gave_up(p_job, CASE p_why WHEN 'waits' THEN 'broken' ELSE p_why END); END IF;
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

-- Everything a player was asked or is about to be, English question and right answer, a page at a time in the order of the
-- ids: p_after is the last id of the page before. One value a page, so no limit on rows cuts it short.
CREATE FUNCTION harness.local_desk_asked(p_part text, p_after text, p_limit integer DEFAULT 2000) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = '' AS $$
DECLARE
  out jsonb;
BEGIN
  IF p_part = 'bank' THEN
    SELECT jsonb_agg(jsonb_build_object('id', x.id, 'prompt', x.prompt ->> 'en', 'answer', (SELECT o -> 'text' ->> 'en' FROM jsonb_array_elements(x.body -> 'options') AS o WHERE o ->> 'is_correct' = 'true' LIMIT 1)) ORDER BY x.id) INTO out
      FROM (SELECT q.id, q.prompt, CASE jsonb_typeof(p.payload) WHEN 'string' THEN (p.payload #>> '{}')::jsonb ELSE p.payload END AS body FROM public.questions q JOIN public.question_payloads p ON p.question_id = q.id
             WHERE q.type = 'mcq_single' AND q.status = 'published' AND q.visibility = 'public' AND q.id > coalesce(nullif(p_after, ''), '00000000-0000-0000-0000-000000000000')::uuid ORDER BY q.id LIMIT p_limit) AS x;
  ELSIF p_part = 'kick-off' THEN
    SELECT jsonb_agg(jsonb_build_object('id', x.item_id, 'prompt', x.payload -> 'prompt' ->> 'en', 'answer', x.payload -> 'options' -> (x.payload ->> 'correctIndex')::integer ->> 'en') ORDER BY x.item_id COLLATE "C") INTO out
      FROM (SELECT item_id, payload FROM public.room_pool WHERE game = 'zone_match' AND enabled AND tags @> ARRAY['mcq'] AND item_id COLLATE "C" > p_after ORDER BY item_id COLLATE "C" LIMIT p_limit) AS x;
  ELSIF p_part IN ('line', 'desk') THEN
    SELECT jsonb_agg(jsonb_build_object('id', x.id, 'prompt', x.prompt, 'answer', (SELECT o -> 'text' ->> 'en' FROM jsonb_array_elements(x.options) AS o WHERE o ->> 'is_correct' = 'true' LIMIT 1)) ORDER BY x.id) INTO out
      FROM (SELECT * FROM (
              SELECT id, payload -> 'prompt' ->> 'en' AS prompt, payload -> 'options' AS options FROM harness.items WHERE p_part = 'line' AND stage IN ('draft', 'validated', 'verified', 'localized', 'approved')
              UNION ALL SELECT id, prompt ->> 'en', options FROM harness.local_desk_questions WHERE p_part = 'desk' AND state <> 'refused') AS all_of_it
             WHERE id > coalesce(nullif(p_after, ''), '00000000-0000-0000-0000-000000000000')::uuid ORDER BY id LIMIT p_limit) AS x;
  ELSE RAISE EXCEPTION 'no such part: %', p_part USING ERRCODE = '22023';
  END IF;
  RETURN coalesce(out, '[]'::jsonb);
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
  ('local_desk.idea_countries', '["ge", "tr"]', 'Local desk: the countries the morning''s ideas are about. Ideas are made only while local_desk.orders_on is "admins" or "editors".')
ON CONFLICT (key) DO NOTHING;

-- ── security ───────────────────────────────────────────────────────────────
ALTER TABLE harness.local_desk_briefs ENABLE ROW LEVEL SECURITY;
ALTER TABLE harness.local_desk_questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE harness.local_desk_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE harness.local_desk_void_presses ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.local_desk_briefs, harness.local_desk_questions, harness.local_desk_jobs, harness.local_desk_void_presses FROM PUBLIC, anon, authenticated;
GRANT ALL ON harness.local_desk_briefs, harness.local_desk_questions, harness.local_desk_jobs, harness.local_desk_void_presses TO service_role;
DO $$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p WHERE p.pronamespace = 'harness'::regnamespace
             AND p.proname IN ('local_desk_whole', 'local_desk_orders_for', 'local_desk_place', 'local_desk_press', 'local_desk_give_up_press', 'local_desk_shut', 'local_desk_goes_on', 'local_desk_end', 'local_desk_asked', 'local_desk_next_round', 'local_desk_settle', 'local_desk_gave_up', 'claim_local_desk_job', 'start_local_desk_run', 'local_desk_job_done', 'local_desk_job_back', 'local_desk_cancel') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
