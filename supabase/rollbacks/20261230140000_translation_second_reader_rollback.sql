-- Undoes 20261230140000_translation_second_reader.sql. Restores claim_job and round_step_done to their prior signatures.
BEGIN;
SET LOCAL lock_timeout = '5s';
DELETE FROM harness.policies WHERE key = 'classic.second_reader.on';
DROP FUNCTION IF EXISTS harness.second_reader_schema_ok();
DROP FUNCTION IF EXISTS harness.round_send_back(uuid, uuid, jsonb, jsonb, timestamptz);

CREATE OR REPLACE FUNCTION harness.claim_job(p_worker text, p_lease_seconds integer, p_games text[])
RETURNS SETOF harness.jobs
LANGUAGE plpgsql
SET search_path = harness, pg_temp
AS $$
DECLARE
  s harness.settings;
  v_day date := (now() AT TIME ZONE 'Asia/Tbilisi')::date;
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
  UPDATE harness.jobs x
     SET status = 'running', lease_owner = p_worker, lease_token = gen_random_uuid(),
         lease_until = now() + make_interval(secs => p_lease_seconds), attempts = x.attempts + 1, started_at = now()
   WHERE x.id = (
     SELECT c.id FROM harness.jobs c JOIN harness.agents a ON a.slug = c.agent_slug
      WHERE c.status = 'queued' AND c.not_before <= now() AND a.status = 'active'
        AND (c.item_id IS NULL OR EXISTS (SELECT 1 FROM harness.items i WHERE i.id = c.item_id AND i.version = c.item_version))
        AND (c.kind NOT IN ('round_plan', 'round_write', 'round_check', 'round_localize', 'round_locale_check')
             OR (CASE WHEN c.kind = 'round_plan' THEN c.input->>'game'
                      ELSE (SELECT d.game FROM harness.day_rounds d WHERE d.id = c.day_round_id) END) = ANY(coalesce(p_games, '{}'::text[])))
      ORDER BY c.priority, c.created_at LIMIT 1 FOR UPDATE OF c SKIP LOCKED
   ) RETURNING x.* INTO j;
  IF j.id IS NULL THEN RETURN; END IF;
  INSERT INTO harness.daily_claims (day, n) VALUES (v_day, 1) ON CONFLICT (day) DO UPDATE SET n = harness.daily_claims.n + 1;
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

CREATE OR REPLACE FUNCTION harness.round_step_done(p_job uuid, p_token uuid, p_body jsonb, p_note text, p_drop boolean, p_next_agent text)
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
         localized = CASE WHEN j.kind IN ('round_localize', 'round_locale_check') THEN p_body ELSE localized END
   WHERE id = j.day_round_id AND status = was;
  IF NOT FOUND THEN RETURN false; END IF;
  IF next_kind IS NOT NULL AND p_next_agent IS NOT NULL THEN
    INSERT INTO harness.jobs (kind, agent_slug, day_round_id, priority) VALUES (next_kind, p_next_agent, j.day_round_id, next_priority);
  END IF;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION harness.round_step_done(uuid, uuid, jsonb, text, boolean, text) FROM PUBLIC;

DROP FUNCTION IF EXISTS harness.round_step_done(uuid, uuid, jsonb, text, boolean, text, jsonb);

ALTER TABLE harness.jobs DROP COLUMN IF EXISTS second_reader;
ALTER TABLE harness.day_rounds DROP COLUMN IF EXISTS localized_by;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.claim_job(text, integer, text[]) TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.claim_job(text, integer) TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.round_step_done(uuid, uuid, jsonb, text, boolean, text) TO service_role';
  END IF;
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261230140000';
  END IF;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
