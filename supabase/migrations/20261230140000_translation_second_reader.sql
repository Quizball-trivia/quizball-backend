-- A translation the Locale Checker wrote again itself is read by an agent of the other AI maker before it goes live
-- (translation-read.ts in the agents repository). Off: a person turns it on. The question waits while that maker has no
-- free account, up to its 48-hour deadline, then is set aside.
INSERT INTO harness.policies (key, value, note) VALUES
  ('classic.second_reader.on', 'false'::jsonb, 'Question line & Play-page day games: whether a text a checker wrote again is read by an agent of the other AI maker before it goes live. Refused twice, or waiting past 48 hours, it is set aside.')
ON CONFLICT (key) DO NOTHING;

-- B7: Store the actual translation writer (model + account provider) atomically alongside the saved day-round translation.
ALTER TABLE harness.day_rounds ADD COLUMN IF NOT EXISTS localized_by jsonb;

-- Point 3: Carry the authoritative switch value read at claim time on the claimed job row itself, so the worker never
-- needs a second policy lookup or a fallible cache while running the job.
ALTER TABLE harness.jobs ADD COLUMN IF NOT EXISTS second_reader boolean;

-- Reads classic.second_reader.on inside the same atomic claim transaction (under the claim_job advisory lock) and writes
-- it onto the claimed job row. When OFF, behaviour is identical to 20261130150000_harness_day_rounds_minuto.sql.
CREATE OR REPLACE FUNCTION harness.claim_job(p_worker text, p_lease_seconds integer, p_games text[])
RETURNS SETOF harness.jobs
LANGUAGE plpgsql
SET search_path = harness, pg_temp
AS $$
DECLARE
  s harness.settings;
  v_day date := (now() AT TIME ZONE 'Asia/Tbilisi')::date;
  v_second_reader_on boolean;
  j harness.jobs;
BEGIN
  IF p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 30 AND 3600 THEN
    RAISE EXCEPTION 'lease must be 30..3600 seconds' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('harness.claim_job'));
  SELECT * INTO s FROM harness.settings WHERE id;
  IF s.paused THEN RETURN; END IF;
  IF coalesce((SELECT n FROM harness.daily_claims WHERE day = v_day), 0) >= s.daily_run_limit THEN RETURN; END IF;

  IF (SELECT count(*) FROM harness.jobs WHERE status = 'running')
     + (SELECT count(*) FROM harness.runs r
         WHERE r.status = 'running' AND r.started_at > now() - interval '15 minutes'
           AND NOT EXISTS (SELECT 1 FROM harness.jobs x WHERE x.id = r.job_id AND x.status = 'running'))
     >= s.max_concurrent_runs THEN RETURN; END IF;

  SELECT coalesce(value = 'true'::jsonb, false) INTO v_second_reader_on
    FROM harness.policies WHERE key = 'classic.second_reader.on';
  v_second_reader_on := coalesce(v_second_reader_on, false);

  UPDATE harness.jobs x
     SET status = 'running',
         lease_owner = p_worker,
         lease_token = gen_random_uuid(),
         lease_until = now() + make_interval(secs => p_lease_seconds),
         attempts = x.attempts + 1,
         started_at = now(),
         second_reader = v_second_reader_on
   WHERE x.id = (
     SELECT c.id
       FROM harness.jobs c
       JOIN harness.agents a ON a.slug = c.agent_slug
      WHERE c.status = 'queued'
        AND c.not_before <= now()
        AND a.status = 'active'
        -- an item job is only worth running while its item is still at that version
        AND (c.item_id IS NULL OR EXISTS (SELECT 1 FROM harness.items i WHERE i.id = c.item_id AND i.version = c.item_version))
        -- a Day Builder job only for a worker that knows its game
        AND (c.kind NOT IN ('round_plan', 'round_write', 'round_check', 'round_localize', 'round_locale_check')
             OR (CASE WHEN c.kind = 'round_plan' THEN c.input->>'game'
                      ELSE (SELECT d.game FROM harness.day_rounds d WHERE d.id = c.day_round_id) END) = ANY(coalesce(p_games, '{}'::text[])))
      ORDER BY c.priority, c.created_at
      LIMIT 1
      FOR UPDATE OF c SKIP LOCKED
   )
  RETURNING x.* INTO j;
  IF j.id IS NULL THEN RETURN; END IF;

  INSERT INTO harness.daily_claims (day, n) VALUES (v_day, 1)
  ON CONFLICT (day) DO UPDATE SET n = harness.daily_claims.n + 1;
  RETURN NEXT j;
END;
$$;
REVOKE ALL ON FUNCTION harness.claim_job(text, integer, text[]) FROM PUBLIC;

CREATE OR REPLACE FUNCTION harness.claim_job(p_worker text, p_lease_seconds integer DEFAULT 600)
RETURNS SETOF harness.jobs
LANGUAGE sql
SET search_path = harness, pg_temp
AS $$ SELECT * FROM harness.claim_job(p_worker, p_lease_seconds, ARRAY['pistas', 'ultimo']::text[]) $$;
REVOKE ALL ON FUNCTION harness.claim_job(text, integer) FROM PUBLIC;

-- B7: Save localized_by atomically inside round_step_done when round_localize completes.
CREATE OR REPLACE FUNCTION harness.round_step_done(p_job uuid, p_token uuid, p_body jsonb, p_note text, p_drop boolean, p_next_agent text, p_writer jsonb)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = harness, pg_temp
AS $$
DECLARE
  j harness.jobs;
  was text;
  becomes text;
  next_kind text;
  next_priority integer;
BEGIN
  SELECT * INTO j FROM harness.jobs WHERE id = p_job AND status = 'running' AND lease_token = p_token FOR UPDATE;
  IF NOT FOUND OR j.day_round_id IS NULL THEN RETURN false; END IF;
  IF j.kind = 'round_write' THEN was := 'planned'; becomes := 'written'; next_kind := 'round_check'; next_priority := 2;
  ELSIF j.kind = 'round_check' THEN was := 'written'; becomes := 'checked'; next_kind := 'round_localize'; next_priority := 2;
  ELSIF j.kind = 'round_localize' THEN was := 'checked'; becomes := 'localized'; next_kind := 'round_locale_check'; next_priority := 1;
  ELSIF j.kind = 'round_locale_check' THEN was := 'localized'; becomes := 'ready'; next_kind := NULL;
  ELSE RETURN false;
  END IF;
  IF p_drop THEN
    UPDATE harness.day_rounds SET status = 'dropped', note = left(coalesce(p_note, 'dropped'), 1000), updated_at = now()
     WHERE id = j.day_round_id AND status = was;
    RETURN FOUND;
  END IF;
  IF jsonb_typeof(p_body) <> 'object' THEN RETURN false; END IF;
  UPDATE harness.day_rounds
     SET status = becomes, updated_at = now(), note = nullif(left(concat_ws('; ', note, nullif(btrim(coalesce(p_note, '')), '')), 1000), ''),
         draft = CASE WHEN j.kind = 'round_write' THEN p_body ELSE draft END,
         checked = CASE WHEN j.kind = 'round_check' THEN p_body ELSE checked END,
         localized = CASE WHEN j.kind IN ('round_localize', 'round_locale_check') THEN p_body ELSE localized END,
         localized_by = CASE WHEN j.kind = 'round_localize' THEN p_writer ELSE localized_by END
   WHERE id = j.day_round_id AND status = was;
  IF NOT FOUND THEN RETURN false; END IF;
  IF next_kind IS NOT NULL AND p_next_agent IS NOT NULL THEN
    INSERT INTO harness.jobs (kind, agent_slug, day_round_id, priority) VALUES (next_kind, p_next_agent, j.day_round_id, next_priority);
  END IF;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION harness.round_step_done(uuid, uuid, jsonb, text, boolean, text, jsonb) FROM PUBLIC;

CREATE OR REPLACE FUNCTION harness.round_step_done(p_job uuid, p_token uuid, p_body jsonb, p_note text, p_drop boolean, p_next_agent text)
RETURNS boolean
LANGUAGE sql
SET search_path = harness, pg_temp
AS $$ SELECT harness.round_step_done(p_job, p_token, p_body, p_note, p_drop, p_next_agent, NULL::jsonb) $$;
REVOKE ALL ON FUNCTION harness.round_step_done(uuid, uuid, jsonb, text, boolean, text) FROM PUBLIC;

-- Atomic, lease-checked reverse transition for sending a refused or incomplete round back to round_localize.
CREATE OR REPLACE FUNCTION harness.round_send_back(p_job uuid, p_token uuid, p_localized jsonb, p_input jsonb, p_not_before timestamptz)
RETURNS text
LANGUAGE plpgsql
SET search_path = harness, pg_temp
AS $$
DECLARE
  j harness.jobs;
BEGIN
  SELECT * INTO j FROM harness.jobs WHERE id = p_job AND status = 'running' AND lease_token = p_token FOR UPDATE;
  IF NOT FOUND OR j.day_round_id IS NULL OR j.kind <> 'round_locale_check' THEN RETURN 'stale'; END IF;
  PERFORM 1 FROM harness.day_rounds WHERE id = j.day_round_id AND status = 'localized' FOR UPDATE;
  IF NOT FOUND THEN RETURN 'stale'; END IF;
  BEGIN
    INSERT INTO harness.jobs (kind, agent_slug, day_round_id, priority, not_before, input)
    VALUES ('round_localize', 'localizer', j.day_round_id, 1, p_not_before, coalesce(p_input, '{}'::jsonb));
  EXCEPTION WHEN unique_violation THEN
    RETURN 'busy';
  END;
  UPDATE harness.day_rounds
     SET status = 'checked',
         localized = coalesce(p_localized, localized),
         updated_at = now()
   WHERE id = j.day_round_id AND status = 'localized';
  RETURN 'ok';
END;
$$;
REVOKE ALL ON FUNCTION harness.round_send_back(uuid, uuid, jsonb, jsonb, timestamptz) FROM PUBLIC;

-- Worker startup guard: verifies this migration's columns and functions exist before the worker claims any job.
CREATE OR REPLACE FUNCTION harness.second_reader_schema_ok()
RETURNS boolean
LANGUAGE sql
SET search_path = harness, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'harness' AND table_name = 'day_rounds' AND column_name = 'localized_by')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'harness' AND table_name = 'jobs' AND column_name = 'second_reader')
     AND to_regprocedure('harness.round_send_back(uuid,uuid,jsonb,jsonb,timestamp with time zone)') IS NOT NULL
     AND to_regprocedure('harness.round_step_done(uuid,uuid,jsonb,text,boolean,text,jsonb)') IS NOT NULL;
$$;
REVOKE ALL ON FUNCTION harness.second_reader_schema_ok() FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.claim_job(text, integer, text[]) TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.claim_job(text, integer) TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.round_step_done(uuid, uuid, jsonb, text, boolean, text, jsonb) TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.round_step_done(uuid, uuid, jsonb, text, boolean, text) TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.round_send_back(uuid, uuid, jsonb, jsonb, timestamptz) TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.second_reader_schema_ok() TO service_role';
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
