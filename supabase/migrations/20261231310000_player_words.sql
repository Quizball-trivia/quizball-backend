-- What players write with a report, read by a small AI that has no tools: is it about our content at all, and about what?
-- A queue of its own that harness.claim_job, which every older worker calls, does not know. What a reading leads to is
-- decided in the backend (harness.player-words.ts). Nothing here runs until the policy reports.words.on is true.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE harness.report_items
  -- Since when reports count for the decision that is open: the first one, or the one that opened the item again (null: first_at).
  ADD COLUMN words_since timestamptz,
  -- It is out of the game already, for this reason, and only waits for what players say besides.
  ADD COLUMN out_why text,
  -- Who last answered everything that was open. And up to when a person had, before each report they answer got a row of its own
  -- (report_complaints): written once, by 20261231310100, and never moved. Opening the item again clears neither.
  ADD COLUMN covered_until timestamptz,
  ADD COLUMN covered_by text;
-- (Existing rows are not read under the lock: 20261231310100 validates it.)
ALTER TABLE harness.report_items
  ADD CONSTRAINT report_items_out_why CHECK (length(out_why) <= 600) NOT VALID,
  ADD CONSTRAINT report_items_covered CHECK ((covered_until IS NULL OR covered_by IS NOT NULL) AND length(covered_by) <= 200) NOT VALID;

-- Everything players say is wrong, one by one: what they pressed (n = 0) and up to three things from what they wrote. An item is
-- closed when none is open. Never a player's own words: the name and the sentence are a reader's, without how to reach anybody
-- and without the names of the match's players, and both go after 90 days.
CREATE TABLE harness.report_complaints (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  game text NOT NULL,
  shelf text NOT NULL,
  item_id text NOT NULL,
  -- Null: what was already open when players' words began to be read.
  report_id uuid,
  n smallint NOT NULL DEFAULT 0 CHECK (n BETWEEN 0 AND 3),
  class text NOT NULL CHECK (class IN ('fact_or_question_wrong', 'wrong_answer_accepted', 'answer_refused', 'translation', 'picture_or_name', 'app_fault', 'unclear', 'not_about_content', 'silent', 'unread', 'earlier')),
  -- Who has it: the two checkers, a person, the second reader, or (closed at once) the check of refused answers.
  route text NOT NULL CHECK (route IN ('checkers', 'person', 'second', 'refusals')),
  why text CHECK (length(why) <= 600),
  name text CHECK (length(name) <= 60),
  english text CHECK (length(english) <= 240),
  language text CHECK (language ~ '^[a-z]{2,3}$'),
  -- The maker of the reader who said so.
  maker text,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- When anything about it changed.
  touched_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  -- 'checkers', 'readers', 'refusals', 'gone', or a person's name.
  closed_by text CHECK (length(closed_by) <= 200),
  FOREIGN KEY (game, shelf, item_id) REFERENCES harness.report_items (game, shelf, item_id) ON DELETE CASCADE,
  CONSTRAINT report_complaints_closed CHECK ((closed_at IS NULL) = (closed_by IS NULL)),
  -- Only two readers of different makers close what one of them called not about our content; a person can too.
  CONSTRAINT report_complaints_second_maker CHECK (route <> 'second' OR (class = 'not_about_content' AND maker IS NOT NULL))
);
CREATE UNIQUE INDEX report_complaints_once ON harness.report_complaints (report_id, n) WHERE report_id IS NOT NULL;
CREATE INDEX idx_report_complaints_item ON harness.report_complaints (game, shelf, item_id);
CREATE INDEX idx_report_complaints_words ON harness.report_complaints (created_at) WHERE english IS NOT NULL OR name IS NOT NULL;

-- One reading by one maker: a packet of what players wrote about one item, or, to confirm, one text alone.
CREATE TABLE harness.report_words (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  game text NOT NULL,
  shelf text NOT NULL,
  item_id text NOT NULL,
  reader text NOT NULL CHECK (reader IN ('first', 'second')),
  agent_slug text NOT NULL REFERENCES harness.agents (slug),
  -- The maker that may not read it: the first reader's.
  not_maker text,
  -- Whose words they are, and under which number each stands.
  reports uuid[] NOT NULL CHECK (cardinality(reports) BETWEEN 1 AND 6),
  numbers smallint[] NOT NULL,
  -- Two texts of ours in a packet, [{n, real}]: a real mistake and empty talk. Whoever gets one wrong is not believed.
  planted jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- What the reader is shown, without how to reach anybody and without the names of the match's players. Emptied when the reading is over.
  input jsonb NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled')),
  -- A code, never a text: an error can quote what a player wrote.
  error text CHECK (error IN ('no_account', 'busy', 'shut', 'timeout', 'provider', 'schema', 'count', 'planted', 'empty', 'database', 'stopped', 'given_up', 'settled')),
  attempts smallint NOT NULL DEFAULT 0,
  max_attempts smallint NOT NULL DEFAULT 3,
  -- How often the first reading was handed to the other maker, because this one had no account or did not get it done.
  handed_over smallint NOT NULL DEFAULT 0,
  lease_owner text,
  lease_token uuid,
  lease_until timestamptz,
  not_before timestamptz NOT NULL DEFAULT now(),
  run_id uuid,
  -- Copied from the run the database started, never from what a model says of itself.
  maker text,
  model text,
  -- [{n, language, complaints: [{class, answer, english}]}], until the backend has taken it into report_complaints.
  answers jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  taken_at timestamptz,
  FOREIGN KEY (game, shelf, item_id) REFERENCES harness.report_items (game, shelf, item_id) ON DELETE CASCADE,
  CONSTRAINT report_words_numbers CHECK (cardinality(numbers) = cardinality(reports)),
  -- What closes something is read alone, by another maker.
  CONSTRAINT report_words_second_alone CHECK (reader = 'first' OR (cardinality(reports) = 1 AND not_maker IS NOT NULL AND maker IS DISTINCT FROM not_maker)),
  CONSTRAINT report_words_first_planted CHECK (reader = 'second' OR jsonb_array_length(planted) = 2),
  CONSTRAINT report_words_lease CHECK (status <> 'running' OR (lease_token IS NOT NULL AND lease_until IS NOT NULL)),
  CONSTRAINT report_words_done CHECK (status <> 'done' OR (maker IS NOT NULL AND (answers IS NOT NULL OR taken_at IS NOT NULL))),
  CONSTRAINT report_words_emptied CHECK (status IN ('queued', 'running') OR input = '{}'::jsonb)
);
CREATE UNIQUE INDEX report_words_one_packet ON harness.report_words (game, shelf, item_id) WHERE reader = 'first' AND status IN ('queued', 'running');
CREATE UNIQUE INDEX report_words_one_confirmation ON harness.report_words (reports) WHERE reader = 'second' AND status IN ('queued', 'running');
CREATE INDEX idx_report_words_live ON harness.report_words (created_at) WHERE status IN ('queued', 'running');
CREATE INDEX idx_report_words_untaken ON harness.report_words (finished_at) WHERE taken_at IS NULL;
CREATE INDEX idx_report_words_created ON harness.report_words (created_at);

-- What the readings of a Georgian day have cost, in cents. A run that ended badly, or has not ended, says nothing: five.
CREATE FUNCTION harness.report_words_cents() RETURNS integer
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT coalesce(sum(CASE WHEN status = 'succeeded' THEN greatest(cost_cents, 1) ELSE 5 END), 0)::integer FROM harness.runs
   WHERE agent_slug IN ('words-reader-claude', 'words-reader-codex') AND started_at >= date_trunc('day', now() AT TIME ZONE 'Asia/Tbilisi') AT TIME ZONE 'Asia/Tbilisi'
$$;

-- Why no reading may start now; null when one may. The caller holds the claim lock, so nobody else takes the last place.
CREATE FUNCTION harness.report_words_shut() RETURNS text
LANGUAGE sql VOLATILE SET search_path = '' AS $$
  SELECT CASE
    WHEN NOT coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = 'reports.words.on'), false) THEN 'reading the words of players is off'
    WHEN s.paused THEN 'the harness is paused'
    WHEN coalesce((SELECT n FROM harness.daily_claims WHERE day = (now() AT TIME ZONE 'Asia/Tbilisi')::date), 0) >= s.daily_run_limit THEN 'the runs of the day are used up'
    WHEN (SELECT count(*) FROM harness.runs WHERE agent_slug IN ('words-reader-claude', 'words-reader-codex') AND started_at >= date_trunc('day', now() AT TIME ZONE 'Asia/Tbilisi') AT TIME ZONE 'Asia/Tbilisi')
      >= coalesce((SELECT CASE jsonb_typeof(value) WHEN 'number' THEN (value #>> '{}')::numeric END FROM harness.policies WHERE key = 'reports.words.per_day'), 0) THEN 'the readings of the day are used up'
    WHEN harness.report_words_cents() >= coalesce((SELECT CASE jsonb_typeof(value) WHEN 'number' THEN (value #>> '{}')::numeric END FROM harness.policies WHERE key = 'reports.words.cents_per_day'), 0) THEN 'the money of the day for readings is spent'
    WHEN (SELECT count(*) FROM harness.jobs WHERE status = 'running')
       + (SELECT count(*) FROM harness.runs r WHERE r.status = 'running' AND r.started_at > now() - interval '15 minutes'
             AND NOT EXISTS (SELECT 1 FROM harness.jobs x WHERE x.id = r.job_id AND x.status = 'running')) >= s.max_concurrent_runs THEN 'as many runs as may be are under way'
  END FROM harness.settings s WHERE s.id
$$;

-- Whether the day still has room for the reports of this reading: how many different ones may be handed to a reader in a Georgian day,
-- the first and the second together, counted by when a reading was begun, not by when it was ordered.
CREATE FUNCTION harness.report_words_fit(p_id uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT (
    SELECT count(DISTINCT x.id) FROM harness.report_words o CROSS JOIN LATERAL unnest(o.reports) AS x(id)
     WHERE o.id = p_id OR o.started_at >= date_trunc('day', now() AT TIME ZONE 'Asia/Tbilisi') AT TIME ZONE 'Asia/Tbilisi'
  ) <= coalesce((SELECT CASE jsonb_typeof(value) WHEN 'number' THEN (value #>> '{}')::numeric END FROM harness.policies WHERE key = 'reports.words.reports_per_day'), 0)
$$;

-- A first reading goes to the other maker, at once the first time and later a few minutes apart. A second one has no other.
CREATE FUNCTION harness.report_words_hand_over(p_id uuid) RETURNS void
LANGUAGE sql SET search_path = '' AS $$
  UPDATE harness.report_words w
     SET agent_slug = o.slug, handed_over = least(w.handed_over + 1, 1000),
         not_before = now() + least(w.handed_over, 6) * interval '5 minutes'
    FROM harness.agents o
   WHERE w.id = p_id AND w.reader = 'first' AND w.status = 'queued' AND o.status = 'active'
     AND o.slug = CASE w.agent_slug WHEN 'words-reader-claude' THEN 'words-reader-codex' ELSE 'words-reader-claude' END
$$;

-- The next reading, a second one before a first. Pause, the day's limits and the number of runs at once hold as for every other job; the day's count goes
-- up when a run starts, so one that only waits for an account costs nothing.
CREATE FUNCTION harness.claim_report_words(p_worker text, p_lease_seconds integer) RETURNS SETOF harness.report_words
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  e record;
  w harness.report_words;
BEGIN
  IF p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 30 AND 3600 THEN RAISE EXCEPTION 'lease must be 30..3600 seconds' USING ERRCODE = '22023'; END IF;
  IF NOT EXISTS (SELECT 1 FROM harness.report_words WHERE status = 'queued' AND not_before <= now() OR status = 'running' AND lease_until < now()) THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('harness.claim_job'));

  UPDATE harness.report_words
     SET status = CASE WHEN attempts < max_attempts THEN 'queued' ELSE 'failed' END, error = 'stopped',
         input = CASE WHEN attempts < max_attempts THEN input ELSE '{}' END, finished_at = CASE WHEN attempts < max_attempts THEN NULL ELSE now() END,
         lease_owner = NULL, lease_token = NULL, lease_until = NULL
   WHERE status = 'running' AND lease_until < now();
  IF harness.report_words_shut() IS NOT NULL THEN RETURN; END IF;

  -- Its agent is paused: the other maker reads it alone.
  FOR e IN SELECT x.id FROM harness.report_words x JOIN harness.agents a ON a.slug = x.agent_slug WHERE x.status = 'queued' AND x.reader = 'first' AND a.status <> 'active' LOOP
    PERFORM harness.report_words_hand_over(e.id);
  END LOOP;

  UPDATE harness.report_words x
     SET status = 'running', lease_owner = p_worker, lease_token = gen_random_uuid(), lease_until = now() + make_interval(secs => p_lease_seconds), attempts = attempts + 1, started_at = now(), run_id = NULL
   WHERE x.id = (SELECT c.id FROM harness.report_words c JOIN harness.agents a ON a.slug = c.agent_slug
                  WHERE c.status = 'queued' AND c.not_before <= now() AND a.status = 'active' AND harness.report_words_fit(c.id) ORDER BY c.reader = 'second' DESC, c.created_at, c.id LIMIT 1 FOR UPDATE OF c SKIP LOCKED)
  RETURNING x.* INTO w;
  IF w.id IS NOT NULL THEN RETURN NEXT w; END IF;
END $$;

-- The run of a reading. Its maker is the account's, and a second reading never starts on the maker of the first.
-- 'words wait: …': not now. Null: it was cancelled, ran out of its lease or was given to somebody else.
CREATE FUNCTION harness.start_report_words_run(p_job uuid, p_token uuid, p_agent text, p_account text, p_provider text, p_model text, p_prompt_version text, p_worker text) RETURNS uuid
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  w harness.report_words;
  v_maker text;
  v_max integer;
  v_shut text;
  v_id uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('harness.claim_job'));
  SELECT * INTO w FROM harness.report_words WHERE id = p_job AND status = 'running' AND lease_token = p_token AND lease_until > now() FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  v_shut := harness.report_words_shut();
  -- (Taken before midnight and begun after it, it is one of the new day.)
  IF v_shut IS NULL AND NOT harness.report_words_fit(p_job) THEN v_shut := 'the reports of the day are used up'; END IF;
  IF v_shut IS NOT NULL THEN RAISE EXCEPTION 'words wait: %', v_shut USING ERRCODE = 'P0001'; END IF;
  SELECT provider, max_parallel INTO v_maker, v_max FROM harness.accounts WHERE id = p_account FOR UPDATE;
  IF v_maker IS DISTINCT FROM p_provider OR p_agent <> w.agent_slug THEN RAISE EXCEPTION 'account % is not of maker %, or % is not the agent of this reading', p_account, p_provider, p_agent; END IF;
  IF v_maker = w.not_maker THEN RAISE EXCEPTION 'the second reading must be done by another maker than %', v_maker; END IF;
  IF v_max IS NOT NULL AND (SELECT count(*) FROM harness.runs WHERE account_id = p_account AND status = 'running' AND started_at > now() - interval '15 minutes') >= v_max THEN
    RAISE EXCEPTION 'seat full: %', p_account USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO harness.runs (agent_slug, account_id, provider, model, prompt_version, worker) VALUES (p_agent, p_account, v_maker, p_model, p_prompt_version, p_worker) RETURNING id INTO v_id;
  UPDATE harness.report_words SET run_id = v_id, started_at = now() WHERE id = p_job;
  INSERT INTO harness.daily_claims (day, n) VALUES ((now() AT TIME ZONE 'Asia/Tbilisi')::date, 1) ON CONFLICT (day) DO UPDATE SET n = harness.daily_claims.n + 1;
  RETURN v_id;
END $$;

-- What the reader said, already without how to reach anybody. 'stale': the reading was given up or taken over. 'planted': it
-- got one of our own texts wrong, so none of it is believed, and another reading is made or the packet is given up.
CREATE FUNCTION harness.report_words_done(p_job uuid, p_token uuid, p_answers jsonb) RETURNS text
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  w harness.report_words;
  r harness.runs;
BEGIN
  SELECT * INTO w FROM harness.report_words WHERE id = p_job AND status = 'running' AND lease_token = p_token AND lease_until > now() FOR UPDATE;
  IF NOT FOUND THEN RETURN 'stale'; END IF;
  SELECT * INTO r FROM harness.runs WHERE id = w.run_id AND status = 'succeeded';
  IF NOT FOUND THEN RAISE EXCEPTION 'no finished run stands behind this reading'; END IF;
  IF (SELECT array_agg((a ->> 'n')::integer ORDER BY (a ->> 'n')::integer) FROM jsonb_array_elements(p_answers) AS a)
     IS DISTINCT FROM (SELECT array_agg(n) FROM generate_series(1, cardinality(w.reports) + jsonb_array_length(w.planted)) AS n)
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_answers) AS a WHERE jsonb_array_length(a -> 'complaints') NOT BETWEEN 1 AND 3) THEN
    RAISE EXCEPTION 'a reading has one answer for each text, with one to three complaints';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(w.planted) AS p JOIN jsonb_array_elements(p_answers) AS a ON a -> 'n' = p -> 'n'
              WHERE CASE WHEN (p ->> 'real')::boolean THEN NOT EXISTS (SELECT 1 FROM jsonb_array_elements(a -> 'complaints') AS c WHERE c ->> 'class' IN ('fact_or_question_wrong', 'wrong_answer_accepted'))
                         ELSE EXISTS (SELECT 1 FROM jsonb_array_elements(a -> 'complaints') AS c WHERE c ->> 'class' <> 'not_about_content') END) THEN
    PERFORM harness.report_words_back(p_job, p_token, 'planted', 'broken');
    RETURN 'planted';
  END IF;
  UPDATE harness.report_words
     SET status = 'done', maker = r.provider, model = r.model, input = '{}', error = NULL, finished_at = now(), lease_owner = NULL, lease_token = NULL, lease_until = NULL,
         answers = (SELECT jsonb_agg(a ORDER BY (a ->> 'n')::integer) FROM jsonb_array_elements(p_answers) AS a WHERE (a ->> 'n')::smallint = ANY (w.numbers))
   WHERE id = p_job;
  RETURN 'ok';
END $$;

-- Back to the queue. p_error: a code. p_why: 'busy' (a place is free again soon), 'shut' (nothing may run now), 'account' (this maker has no
-- account now) or 'broken'. After the last two a first reading goes to the other maker. One that started no run loses no try.
CREATE FUNCTION harness.report_words_back(p_job uuid, p_token uuid, p_error text, p_why text, p_not_before timestamptz DEFAULT NULL) RETURNS boolean
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  w harness.report_words;
  v_over boolean;
BEGIN
  IF p_why NOT IN ('busy', 'shut', 'account', 'broken') THEN RAISE EXCEPTION 'no such reason: %', p_why USING ERRCODE = '22023'; END IF;
  SELECT * INTO w FROM harness.report_words WHERE id = p_job AND status = 'running' AND lease_token = p_token AND lease_until > now() FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  v_over := w.run_id IS NOT NULL AND w.attempts >= w.max_attempts;
  UPDATE harness.report_words
     SET status = CASE WHEN v_over THEN 'failed' ELSE 'queued' END, attempts = CASE WHEN w.run_id IS NULL THEN greatest(attempts - 1, 0) ELSE attempts END,
         input = CASE WHEN v_over THEN '{}' ELSE input END, finished_at = CASE WHEN v_over THEN now() END, error = p_error,
         not_before = greatest(coalesce(p_not_before, now()), now() + interval '1 minute'),
         lease_owner = NULL, lease_token = NULL, lease_until = NULL
   WHERE id = p_job;
  -- The other maker does not wait for this one's account.
  IF p_why IN ('account', 'broken') THEN PERFORM harness.report_words_hand_over(p_job); END IF;
  RETURN true;
END $$;

-- ── who reads ──────────────────────────────────────────────────────────────
-- Neither has a stand-in of the other maker: which one reads is decided above.
INSERT INTO harness.agents (slug, name, team, description, provider, model, effort, primary_account, fallback_accounts, max_turns, timeout_ms)
SELECT v.slug, v.name, a.team, v.description, a.provider, v.model, v.effort, a.primary_account, a.fallback_accounts, 2, 300000
  FROM (VALUES
    ('words-reader-claude', 'Words Reader (Claude)', 'answer-checker-claude', 'claude-sonnet-5-6', NULL,
     'Reads what players write with a report, in any language, and says in one English sentence what it is about. It has no tools and decides nothing.'),
    ('words-reader-codex', 'Words Reader (Codex)', 'answer-checker-codex', 'gpt-6.3-astra', 'low',
     'Reads again what the first reader called not about our content, without knowing that. Only when both say so is a report closed without a person.')
  ) AS v (slug, name, pattern, model, effort, description) JOIN harness.agents a ON a.slug = v.pattern
ON CONFLICT (slug) DO UPDATE SET status = 'active';   -- paused by this migration's rollback
DO $$ BEGIN
  IF (SELECT count(*) FROM harness.agents WHERE slug IN ('words-reader-claude', 'words-reader-codex')) <> 2 THEN RAISE EXCEPTION 'The answer checkers are not here, so the readers of players’ words have no accounts to start from'; END IF;
END $$;

INSERT INTO harness.policies (key, value, note) VALUES
  ('reports.words.on', 'false'::jsonb, 'Reports of players: whether what they wrote is read by an AI without tools, and leads to something. Off: a person reads every one.'),
  ('reports.words.per_day', '60'::jsonb, 'Reports of players: how many readings of their words may run in a Georgian day, both readers together.'),
  ('reports.words.since', 'null'::jsonb, 'Reports of players: only what they wrote from this time on is ever shown to an AI, as "2027-01-04T10:00:00+04:00". Without a time nothing is read, also when it is switched on.'),
  ('reports.words.reports_per_day', '10'::jsonb, 'Reports of players: how many different reports an AI is given in a Georgian day, first and second readings together. A report read twice on one day counts once.'),
  ('reports.words.cents_per_day', '100'::jsonb, 'Reports of players: what the readings of their words may cost in a Georgian day, in cents, both readers together. An estimate by list prices: no new reading starts once it is reached. Its own line, beside the money of the checkers.')
ON CONFLICT (key) DO NOTHING;

-- ── security ───────────────────────────────────────────────────────────────
ALTER TABLE harness.report_words ENABLE ROW LEVEL SECURITY;
ALTER TABLE harness.report_complaints ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.report_words, harness.report_complaints FROM PUBLIC, anon, authenticated;
GRANT ALL ON harness.report_words, harness.report_complaints TO service_role;
DO $$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p WHERE p.pronamespace = 'harness'::regnamespace
             AND p.proname IN ('report_words_shut', 'report_words_cents', 'report_words_fit', 'report_words_hand_over', 'claim_report_words', 'start_report_words_run', 'report_words_done', 'report_words_back') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END $$;

-- Last, so that a table players write to is held no longer than this one line takes.
-- "My answer was right": whether the game was asked, as the report came in, if it had refused that answer to that player. Null: an
-- older report, a copy made by us, or another kind.
ALTER TABLE public.game_reports ADD COLUMN refusal_checked boolean;

NOTIFY pgrst, 'reload schema';
