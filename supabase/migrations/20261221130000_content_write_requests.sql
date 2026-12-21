-- "Write more" in HQ: a person (or the daily writer) asks for new questions for a ranked game's category. The writer
-- takes the oldest waiting request; what it writes is checked like every other question before it is switched on.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- The wording key the functions below compare by; the same definition 20261221150000 (re)creates, needed here first.
CREATE OR REPLACE FUNCTION public.zone_prompt_key(p text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$ SELECT lower(btrim(regexp_replace(normalize(coalesce(p, ''), NFC), '\s+', ' ', 'g'))) $$;

CREATE TABLE IF NOT EXISTS harness.content_write_requests (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  game         text NOT NULL CHECK (game IN ('zone_match')),
  -- NULL: the thinnest categories first.
  category_id  text,
  kind         text NOT NULL CHECK (kind IN ('mcq', 'stat')),
  wanted       integer NOT NULL CHECK (wanted BETWEEN 1 AND 100),
  status       text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'writing', 'checking', 'done', 'failed', 'cancelled')),
  written      integer NOT NULL DEFAULT 0,
  passed       integer NOT NULL DEFAULT 0,
  note         text,
  -- Handed to whoever took the request: only they can hand in for it or give it up.
  claim        uuid,
  requested_by text NOT NULL,
  -- HQ's key for one click: asking again after an answer that never arrived finds this request, not a second one.
  request_key  uuid UNIQUE,
  -- What HQ asked for with that key (kind|category or blank|how many), as sent: the writer fills in the category later.
  asked_as     text,
  requested_at timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  -- Set by a restore after a rollback (release runbook): the 7-day limits count from here, not across the time it was gone.
  resumed_at   timestamptz
);
CREATE INDEX IF NOT EXISTS content_write_requests_open ON harness.content_write_requests (game, requested_at) WHERE status IN ('waiting', 'writing', 'checking');
ALTER TABLE harness.content_write_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.content_write_requests FROM PUBLIC, anon, authenticated;

-- What the writer handed in. The daily check asks both checkers about each one, blind, before any other new question;
-- one both get right goes into the pool switched on, any other stays here as turned down, with the reason.
CREATE TABLE IF NOT EXISTS harness.content_write_items (
  game        text NOT NULL,
  item_id     text NOT NULL,
  request_id  uuid NOT NULL REFERENCES harness.content_write_requests(id) ON DELETE CASCADE,
  tag         text NOT NULL CHECK (tag IN ('mcq', 'stat')),
  difficulty  text NOT NULL CHECK (difficulty IN ('easy', 'medium', 'hard')),
  fingerprint text NOT NULL,
  payload     jsonb NOT NULL,
  writer      text NOT NULL,
  status      text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'asked', 'added', 'turned_down')),
  note        text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  decided_at  timestamptz,
  PRIMARY KEY (game, item_id)
);
CREATE INDEX IF NOT EXISTS content_write_items_waiting ON harness.content_write_items (game, status, created_at);
CREATE INDEX IF NOT EXISTS content_write_items_request ON harness.content_write_items (request_id);
ALTER TABLE harness.content_write_items ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.content_write_items FROM PUBLIC, anon, authenticated;

ALTER TABLE harness.jobs ADD COLUMN IF NOT EXISTS write_request_id uuid REFERENCES harness.content_write_requests(id) ON DELETE CASCADE;
-- A writer job belongs to a request, and only a writer job does (NOT VALID: validated by 20261221140000).
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_write_request') THEN
    ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_write_request CHECK ((kind = 'content_write') = (write_request_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
-- Its index on harness.jobs is built without blocking the queue, alone in its file (20261221130100).
DO $$
DECLARE
  kinds text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_kind');
  target text := (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint WHERE conrelid = 'harness.jobs'::regclass AND conname = 'harness_jobs_target');
BEGIN
  IF kinds IS NULL OR target IS NULL THEN RAISE EXCEPTION 'harness.jobs is missing its kind or target rule'; END IF;
  IF position('content_write' IN kinds) = 0 THEN
    ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_kind;
    EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_kind CHECK ((%s) OR kind = ''content_write'') NOT VALID', kinds);
  END IF;
  IF position('write_request_id' IN target) = 0 THEN
    ALTER TABLE harness.jobs DROP CONSTRAINT harness_jobs_target;
    EXECUTE format('ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_target CHECK ((%s) OR write_request_id IS NOT NULL) NOT VALID', target);
  END IF;
END $$;

-- An AI writer job is only ever for a four-option request: number questions are the facts writer's, from match data.
CREATE OR REPLACE FUNCTION harness.content_write_job_kind()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = harness, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM harness.content_write_requests WHERE id = NEW.write_request_id AND kind = 'mcq') THEN
    RAISE EXCEPTION 'a writer job is for a four-option request only';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION harness.content_write_job_kind() FROM PUBLIC;
DROP TRIGGER IF EXISTS harness_jobs_write_request_kind ON harness.jobs;
CREATE TRIGGER harness_jobs_write_request_kind BEFORE INSERT OR UPDATE OF write_request_id ON harness.jobs
  FOR EACH ROW WHEN (NEW.write_request_id IS NOT NULL) EXECUTE FUNCTION harness.content_write_job_kind();

-- The writer takes the oldest waiting request of its kind. A request without a category gets the one with the fewest
-- questions of that kind now. Returned with what the category already asks, so nothing is written twice.
CREATE OR REPLACE FUNCTION harness.content_write_take(p_kind text, p_writer text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = harness, public, pg_temp
AS $$
DECLARE
  r harness.content_write_requests;
  cat text;
  category jsonb;
  v_claim uuid := gen_random_uuid();
BEGIN
  LOOP
    SELECT * INTO r FROM harness.content_write_requests WHERE game = 'zone_match' AND kind = p_kind AND status = 'waiting'
     ORDER BY requested_at LIMIT 1 FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN RETURN NULL; END IF;
    cat := r.category_id;
    IF cat IS NULL THEN
      -- The thinnest category, but not one already being written for, nor one whose writer came back empty lately:
      -- otherwise a category with nothing left to write would be asked again every day and the next never reached.
      -- Only a category in play (live four-option questions): one the last pool load retired is brought back by hand.
      SELECT c.id INTO cat FROM (
        SELECT payload->'category'->>'id' AS id FROM public.room_pool
         WHERE game = 'zone_match' AND enabled AND tags @> ARRAY['mcq']::text[] AND payload->'category'->>'id' ~ '^[0-9a-f-]{36}$' GROUP BY 1) c
        LEFT JOIN public.room_pool p ON p.game = 'zone_match' AND p.enabled AND p.tags @> ARRAY[p_kind]::text[] AND p.payload->'category'->>'id' = c.id
       GROUP BY c.id
       ORDER BY EXISTS (SELECT 1 FROM harness.content_write_requests q WHERE q.game = 'zone_match' AND q.kind = p_kind AND q.category_id = c.id AND q.id <> r.id
                         AND (q.status IN ('writing', 'checking') OR (q.status = 'failed' AND q.finished_at > now() - interval '3 days'))),
                count(p.item_id), c.id
       LIMIT 1;
    END IF;
    SELECT payload->'category' INTO category FROM public.room_pool
     WHERE game = 'zone_match' AND tags @> ARRAY['mcq']::text[] AND payload->'category'->>'id' = cat ORDER BY enabled DESC, item_id LIMIT 1;
    EXIT WHEN category IS NOT NULL;
    UPDATE harness.content_write_requests SET status = 'failed', note = 'No such category', updated_at = now(), finished_at = now() WHERE id = r.id;
  END LOOP;
  UPDATE harness.content_write_requests SET status = 'writing', category_id = cat, claim = v_claim, note = left('Writing: ' || p_writer, 500), updated_at = now() WHERE id = r.id;
  RETURN jsonb_build_object(
    'id', r.id, 'claim', v_claim, 'kind', r.kind, 'wanted', r.wanted, 'category', category,
    'asked', coalesce((SELECT jsonb_agg(x.prompt) FROM (
      SELECT payload->'prompt'->>'en' AS prompt FROM public.room_pool WHERE game = 'zone_match' AND payload->'category'->>'id' = cat
      UNION SELECT payload->'prompt'->>'en' FROM harness.content_write_items WHERE game = 'zone_match' AND payload->'category'->>'id' = cat) x
     WHERE x.prompt IS NOT NULL), '[]'::jsonb));
END;
$$;

-- What the writer made for a request it took. Ids, the category and the source line are set here, never by the writer.
-- Returns how many were kept: one that is already in the pool or was already written is left out. NULL when the request
-- is no longer this writer's (claim lost, closed), so a writer can tell that from a hand-in that kept nothing.
CREATE OR REPLACE FUNCTION harness.content_write_submit(p_request uuid, p_claim uuid, p_writer text, p_items jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = harness, public, pg_temp
AS $$
DECLARE
  r harness.content_write_requests;
  category jsonb;
  it jsonb;
  v_en text;
  v_key text;
  v_id text;
  items jsonb;
  kept integer := 0;
BEGIN
  SELECT * INTO r FROM harness.content_write_requests WHERE content_write_requests.id = p_request AND claim = p_claim AND status = 'writing' FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- A number question carries only its category's id; a four-option question the whole category, as the pool stores them.
  IF r.kind = 'stat' THEN
    category := jsonb_build_object('id', r.category_id);
  ELSE
    SELECT payload->'category' INTO category FROM public.room_pool
     WHERE game = 'zone_match' AND tags @> ARRAY['mcq']::text[] AND payload->'category'->>'id' = r.category_id ORDER BY enabled DESC, item_id LIMIT 1;
  END IF;
  -- Only as many as were asked for are read, and a hand-in is a list.
  items := (SELECT coalesce(jsonb_agg(x ORDER BY n), '[]'::jsonb) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_items) = 'array' THEN p_items ELSE '[]'::jsonb END)
            WITH ORDINALITY AS e(x, n) WHERE n <= r.wanted);
  -- One wording, one key: the pool's own (public.zone_prompt_key, kept through that migration's rollback) for the lock,
  -- the id, the fingerprint and every comparison. Two writers handing in one wording at once (for two categories: two
  -- ids) would both pass the checks below, so each wording is locked first, all of them in one order: the second waits
  -- and then finds the first's.
  PERFORM pg_advisory_xact_lock(k) FROM (
    SELECT DISTINCT hashtext('content_write_wording:' || public.zone_prompt_key(x->'prompt'->>'en')) AS k
      FROM jsonb_array_elements(items) AS x WHERE public.zone_prompt_key(x->'prompt'->>'en') <> '') w ORDER BY k;
  FOR it IN SELECT * FROM jsonb_array_elements(items) LOOP
    v_en := btrim(it->'prompt'->>'en');
    v_key := public.zone_prompt_key(v_en);
    CONTINUE WHEN v_key = '';
    v_id := (CASE r.kind WHEN 'mcq' THEN 'zq-' ELSE 'zs-' END) || left(encode(sha256(convert_to('written:' || r.category_id || ':' || v_key, 'UTF8')), 'hex'), 16);
    -- The same question in any category would be the same pool fingerprint: the pool keeps one, so it is not handed in twice.
    CONTINUE WHEN EXISTS (SELECT 1 FROM public.room_pool WHERE game = 'zone_match' AND item_id = v_id)
              OR EXISTS (SELECT 1 FROM public.room_pool WHERE game = 'zone_match'
                            AND (public.zone_prompt_key(payload->'prompt'->>'en') = v_key OR fingerprint = left(encode(sha256(convert_to('written:' || v_key, 'UTF8')), 'hex'), 16)))
              OR EXISTS (SELECT 1 FROM harness.content_write_items WHERE game = 'zone_match' AND public.zone_prompt_key(payload->'prompt'->>'en') = v_key);
    INSERT INTO harness.content_write_items (game, item_id, request_id, tag, difficulty, fingerprint, payload, writer)
    VALUES ('zone_match', v_id, r.id, r.kind,
            CASE WHEN it->>'difficulty' IN ('easy', 'medium', 'hard') THEN it->>'difficulty' ELSE 'medium' END,
            left(encode(sha256(convert_to('written:' || v_key, 'UTF8')), 'hex'), 16),
            (it - 'difficulty' - 'id' - 'category') || jsonb_build_object('id', v_id, 'category', category,
              'source', left(coalesce(nullif(btrim(it->>'source'), ''), p_writer), 200)),
            left(p_writer, 80))
    ON CONFLICT DO NOTHING;
    IF FOUND THEN kept := kept + 1; END IF;
  END LOOP;
  UPDATE harness.content_write_requests
     SET written = written + kept, updated_at = now(),
         status = CASE WHEN kept > 0 THEN 'checking' ELSE 'failed' END,
         note = CASE WHEN kept > 0 THEN 'Waiting for the two checkers' ELSE 'Nothing new was written' END,
         finished_at = CASE WHEN kept > 0 THEN NULL ELSE now() END
   WHERE id = r.id;
  RETURN kept;
END;
$$;

-- A writer that took a request and has nothing to hand in says why, so the request does not wait for ever.
CREATE OR REPLACE FUNCTION harness.content_write_fail(p_request uuid, p_claim uuid, p_note text)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = harness, pg_temp
AS $$
  UPDATE harness.content_write_requests SET status = 'failed', note = left(coalesce(nullif(btrim(p_note), ''), 'The writer gave up'), 500), updated_at = now(), finished_at = now()
   WHERE id = p_request AND claim = p_claim AND status = 'writing' RETURNING true;
$$;

-- The facts writer's own door: it may take number requests only, and reads what it needs to skip (asked already, the
-- category's number kinds, its four-option answers a number would give away) for the request it holds, nothing else.
CREATE OR REPLACE FUNCTION harness.content_write_take_stat(p_writer text)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = harness, public, pg_temp
AS $$ SELECT harness.content_write_take('stat', p_writer) $$;

CREATE OR REPLACE FUNCTION harness.content_write_stat_context(p_request uuid, p_claim uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = harness, public, pg_temp
AS $$
  SELECT jsonb_build_object(
    'taken', coalesce((SELECT jsonb_agg(DISTINCT x.p) FROM (
        -- As submission compares them (zone_prompt_key): the writer skips exactly what would be refused.
        SELECT public.zone_prompt_key(payload->'prompt'->>'en') AS p FROM public.room_pool WHERE game = 'zone_match'
        UNION SELECT public.zone_prompt_key(payload->'prompt'->>'en') FROM harness.content_write_items WHERE game = 'zone_match') x WHERE x.p <> ''), '[]'::jsonb),
    'kinds', coalesce((SELECT jsonb_object_agg(k.kind, k.n) FROM (
        SELECT payload->>'kind' AS kind, count(*) AS n FROM public.room_pool
         WHERE game = 'zone_match' AND enabled AND tags @> ARRAY['stat']::text[] AND payload->'category'->>'id' = r.category_id AND payload->>'kind' IS NOT NULL GROUP BY 1) k), '{}'::jsonb),
    'mcq', coalesce((SELECT jsonb_agg(jsonb_build_array(payload->'prompt'->>'en', payload->'options'->((payload->>'correctIndex')::int)->>'en')) FROM public.room_pool
         WHERE game = 'zone_match' AND enabled AND tags @> ARRAY['mcq']::text[] AND payload->'category'->>'id' = r.category_id), '[]'::jsonb))
    FROM harness.content_write_requests r WHERE r.id = p_request AND r.claim = p_claim AND r.kind = 'stat' AND r.status = 'writing';
$$;

-- The same, from a writer agent's job: only while the job still holds its lease. NULL when it no longer does, so the
-- agent can tell a lost lease from a hand-in that kept nothing.
CREATE OR REPLACE FUNCTION harness.content_write_done(p_job uuid, p_token uuid, p_model text, p_items jsonb)
RETURNS integer
LANGUAGE plpgsql
SET search_path = harness, public, pg_temp
AS $$
DECLARE
  j harness.jobs;
  kept integer;
BEGIN
  SELECT * INTO j FROM harness.jobs WHERE id = p_job AND kind = 'content_write' FOR UPDATE;
  IF NOT FOUND OR j.write_request_id IS NULL THEN RETURN NULL; END IF;
  -- An agent writes four-option questions only; number requests are the facts writer's.
  PERFORM 1 FROM harness.content_write_requests WHERE id = j.write_request_id AND kind = 'mcq' AND status = 'writing' FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- The lease is read only once both locks are held, against the wall clock (now() is when the transaction began).
  IF j.status <> 'running' OR j.lease_token IS DISTINCT FROM p_token OR j.lease_until <= clock_timestamp() THEN RETURN NULL; END IF;
  kept := harness.content_write_submit(j.write_request_id, (SELECT claim FROM harness.content_write_requests WHERE id = j.write_request_id), left(coalesce(j.agent_slug, 'writer') || ' (' || coalesce(p_model, '?') || ')', 80), p_items);
  -- The hand-in may have waited for another writer's wording lock: a lease that ran out meanwhile takes all of it back.
  IF j.lease_until <= clock_timestamp() THEN RAISE EXCEPTION 'the lease ran out while the questions were handed in'; END IF;
  RETURN kept;
END;
$$;
REVOKE ALL ON FUNCTION harness.content_write_take(text, text), harness.content_write_submit(uuid, uuid, text, jsonb), harness.content_write_done(uuid, uuid, text, jsonb), harness.content_write_fail(uuid, uuid, text),
  harness.content_write_take_stat(text), harness.content_write_stat_context(uuid, uuid) FROM PUBLIC;

-- How many number facts the nightly count found per category (the facts writer reports it): counts and category ids
-- only, for HQ's runway. One row per game, replaced whole.
CREATE TABLE IF NOT EXISTS harness.content_fact_stock (
  game      text PRIMARY KEY CHECK (game IN ('zone_match')),
  built_at  timestamptz NOT NULL,
  report    jsonb NOT NULL,
  received  timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE harness.content_fact_stock ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.content_fact_stock FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION harness.content_write_stock(p_writer text, p_report jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = harness, public, pg_temp
AS $$
DECLARE
  rows jsonb;
  built timestamptz;
BEGIN
  -- When it was counted: a plain date and time, not in the future (a few minutes' clock skew allowed), not older than
  -- 30 days; anything else is refused and the last count stays.
  IF coalesce(p_report->>'built', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$' THEN
    RAISE EXCEPTION 'the count needs the time it was made' USING ERRCODE = '22023';
  END IF;
  built := (p_report->>'built')::timestamptz;
  IF built > now() + interval '10 minutes' OR built < now() - interval '30 days' THEN
    RAISE EXCEPTION 'the count''s time is out of range' USING ERRCODE = '22023';
  END IF;
  -- A count too big to keep whole is refused, not cut (a cut list would show fewer facts left than there are).
  IF jsonb_typeof(p_report->'unused') = 'array' AND jsonb_array_length(p_report->'unused') > 50000 THEN
    RAISE EXCEPTION 'the count lists more than 50000 wordings left' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_report->'categories') = 'array' AND jsonb_array_length(p_report->'categories') > 300
     OR jsonb_typeof(p_report->'sources') = 'array' AND jsonb_array_length(p_report->'sources') > 20
     OR jsonb_typeof(p_report->'unused') = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements(p_report->'unused') u
                                                               WHERE jsonb_typeof(u->'c') = 'array' AND jsonb_array_length(u->'c') > 20) THEN
    RAISE EXCEPTION 'the count lists more categories or sources than it may (300 categories, 20 sources, 20 categories a wording)' USING ERRCODE = '22023';
  END IF;
  -- Kept as counts: per category its id and four whole numbers, the sources' names and versions, and the hashes of the
  -- wordings left (below); nothing else.
  SELECT coalesce(jsonb_agg(jsonb_build_object('category', c->>'category', 'facts', (c->>'facts')::int, 'wordable', (c->>'wordable')::int, 'inPool', (c->>'inPool')::int, 'left', (c->>'left')::int)), '[]'::jsonb)
    INTO rows
    FROM (SELECT c FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_report->'categories') = 'array' THEN p_report->'categories' ELSE '[]'::jsonb END) AS c LIMIT 300) x
   WHERE c->>'category' ~ '^[0-9a-f-]{36}$' AND c->>'facts' ~ '^[0-9]{1,6}$' AND c->>'wordable' ~ '^[0-9]{1,6}$' AND c->>'inPool' ~ '^[0-9]{1,6}$' AND c->>'left' ~ '^[0-9]{1,6}$';
  INSERT INTO harness.content_fact_stock (game, built_at, report)
  VALUES ('zone_match', built, jsonb_build_object('categories', rows, 'writer', left(p_writer, 80),
          -- The totals count each wording once (categories share facts).
          'wordable', CASE WHEN p_report->>'wordable' ~ '^[0-9]{1,6}$' THEN (p_report->>'wordable')::int END,
          'left', CASE WHEN p_report->>'left' ~ '^[0-9]{1,6}$' THEN (p_report->>'left')::int END,
          -- The wordings still left, each as a short one-way hash (never its text: md5 of zone_prompt_key, as below) with
          -- the categories it serves, so HQ can take off exactly what cannot be handed in any more; absent in older counts.
          'unused', CASE WHEN jsonb_typeof(p_report->'unused') = 'array' THEN coalesce((
            SELECT jsonb_agg(jsonb_build_object('k', u->>'k', 'c', (
                     SELECT coalesce(jsonb_agg(v), '[]'::jsonb) FROM (SELECT v FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(u->'c') = 'array' THEN u->'c' ELSE '[]'::jsonb END) AS v LIMIT 20) vv
                      WHERE v ~ '^[0-9a-f-]{36}$')))
              FROM (SELECT u FROM jsonb_array_elements(p_report->'unused') AS u LIMIT 50000) z WHERE u->>'k' ~ '^[0-9a-f]{12}$'), '[]'::jsonb) END,
          'sources', coalesce((SELECT jsonb_agg(jsonb_build_object('name', left(s->>'name', 40), 'version', left(s->>'version', 80), 'loaded', left(s->>'loaded', 40)))
                                 FROM (SELECT s FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_report->'sources') = 'array' THEN p_report->'sources' ELSE '[]'::jsonb END) AS s LIMIT 20) y), '[]'::jsonb)))
  ON CONFLICT (game) DO UPDATE SET built_at = EXCLUDED.built_at, report = EXCLUDED.report, received = now()
   WHERE harness.content_fact_stock.built_at <= EXCLUDED.built_at;
END;
$$;
REVOKE ALL ON FUNCTION harness.content_write_stock(text, jsonb) FROM PUBLIC;

-- The writer of new four-option questions. Number questions are not written by a model: they are counted from match
-- data in the shared facts database and handed in by the facts writer (content_write_submit).
INSERT INTO harness.agents (slug, name, team, description, provider, model, effort, primary_account, fallback_accounts, max_turns, timeout_ms)
VALUES ('kickoff-writer', 'Kick Off Writer', 'making',
        'Writes new four-option questions for a Kick Off category in all twelve languages, each with where its answer comes from. Two checkers answer each one blind before it can go live.',
        'claude', 'claude-opus-5-5', NULL, 'claude-premium-2',
        ARRAY['claude-premium-1', 'claude-premium-5', 'claude-premium-4', 'claude-premium-3', 'claude-ultra'], 60, 540000)
ON CONFLICT (slug) DO UPDATE SET status = 'active';   -- paused by this migration's rollback

INSERT INTO harness.policies (key, value, note) VALUES
  -- Starts off, like the daily check: switched on from HQ once the writers are running.
  ('content_write.zone_match.on', 'false'::jsonb, 'Kick Off: whether new questions are written every day (four-option for the thinnest category, numbers for every category).'),
  ('content_write.zone_match.per_day', '{"mcq": 10, "stat": 1}'::jsonb, 'Kick Off: four-option questions asked each day, and number questions asked each day for every category with facts left (at most 3).')
ON CONFLICT (key) DO NOTHING;

-- These run as their owner, so the facts writer logs in with a role allowed only take_stat, stat_context, submit and fail.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION harness.content_write_take(text, text), harness.content_write_submit(uuid, uuid, text, jsonb), harness.content_write_done(uuid, uuid, text, jsonb), harness.content_write_fail(uuid, uuid, text), harness.content_write_take_stat(text), harness.content_write_stat_context(uuid, uuid), harness.content_write_stock(text, jsonb) FROM anon, authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT ALL ON harness.content_write_requests, harness.content_write_items, harness.content_fact_stock TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.content_write_take(text, text), harness.content_write_submit(uuid, uuid, text, jsonb), harness.content_write_done(uuid, uuid, text, jsonb), harness.content_write_fail(uuid, uuid, text) TO service_role';
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
