-- Rollback for 20261130150000 and 20261130150001 (Minuto in the Day Builder). Run by hand, as written (psql -f, NOT -1):
-- one transaction with its own BEGIN/COMMIT, then the validation after it. Days already stored stay: they passed
-- Minuto's own seed and are recorded in its ledger.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '15s';
-- Fence everything that could still add Minuto work, in the order they lock (advisory locks, then jobs, then rounds), so
-- nothing in flight commits a Minuto order, round or job after the rows below are deleted: an order being made and a
-- day being built finish first (their advisory locks); then no job is claimed, finished or queued, and
-- no round saved, until this commits (the table locks; every writer of rounds holds its job row first). The rounds are
-- locked in the mode the checks below need, at once, never upgraded later. A lock timeout or a deadlock aborts the
-- whole rollback and changes nothing: run it again.
SELECT pg_advisory_xact_lock(hashtext('harness_day_order'), hashtext('minuto'));
SELECT pg_advisory_xact_lock(hashtext('harness_day_build'), hashtext('minuto'));
-- Every game's ordering too: an order reads the rounds and then writes a job, which would deadlock with the locks below.
SELECT pg_advisory_xact_lock(hashtext('harness_day_order'), hashtext('pistas'));
SELECT pg_advisory_xact_lock(hashtext('harness_day_order'), hashtext('ultimo'));
LOCK TABLE harness.jobs IN EXCLUSIVE MODE;
LOCK TABLE harness.day_rounds IN ACCESS EXCLUSIVE MODE;
-- Agent runs still going for these jobs are left alone: they end themselves (a run's job id just becomes NULL), and
-- claim_job counts them for at most 15 minutes.
DELETE FROM harness.jobs
 WHERE (kind = 'round_plan' AND input->>'game' = 'minuto')
    OR day_round_id IN (SELECT id FROM harness.day_rounds WHERE game = 'minuto');
DELETE FROM harness.day_rounds WHERE game = 'minuto';
DROP TABLE IF EXISTS harness.minuto_candidates;
ALTER TABLE harness.day_rounds DROP CONSTRAINT IF EXISTS harness_day_rounds_game;
ALTER TABLE harness.day_rounds ADD CONSTRAINT harness_day_rounds_game CHECK (game IN ('pistas', 'ultimo')) NOT VALID;
-- claim_job as in 20261125120000_harness_core.sql (every worker's Day Builder jobs are claimed by any worker again).
DROP FUNCTION IF EXISTS harness.claim_job(text, integer, text[]);
CREATE OR REPLACE FUNCTION harness.claim_job(p_worker text, p_lease_seconds integer DEFAULT 600)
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
  -- Running jobs, plus agent runs still executing for jobs that were cancelled
  -- under them (a superseded checker keeps running until its model answers).
  IF (SELECT count(*) FROM harness.jobs WHERE status = 'running')
     + (SELECT count(*) FROM harness.runs r
         WHERE r.status = 'running' AND r.started_at > now() - interval '15 minutes'
           AND NOT EXISTS (SELECT 1 FROM harness.jobs x WHERE x.id = r.job_id AND x.status = 'running'))
     >= s.max_concurrent_runs THEN RETURN; END IF;

  UPDATE harness.jobs x
     SET status = 'running',
         lease_owner = p_worker,
         lease_token = gen_random_uuid(),
         lease_until = now() + make_interval(secs => p_lease_seconds),
         attempts = x.attempts + 1,
         started_at = now()
   WHERE x.id = (
     SELECT c.id
       FROM harness.jobs c
       JOIN harness.agents a ON a.slug = c.agent_slug
      WHERE c.status = 'queued'
        AND c.not_before <= now()
        AND a.status = 'active'
        -- an item job is only worth running while its item is still at that version
        AND (c.item_id IS NULL OR EXISTS (SELECT 1 FROM harness.items i WHERE i.id = c.item_id AND i.version = c.item_version))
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
REVOKE ALL ON FUNCTION harness.claim_job(text, integer) FROM PUBLIC;

-- rounds_planned as in 20261128130000_harness_day_rounds.sql.
CREATE OR REPLACE FUNCTION harness.rounds_planned(p_job uuid, p_token uuid, p_rounds jsonb, p_writer text)
RETURNS integer
LANGUAGE plpgsql
SET search_path = harness, pg_temp
AS $$
DECLARE
  j harness.jobs;
  r record;
  new_id uuid;
  n integer := 0;
  taken jsonb := '{"easy": 0, "medium": 0, "hard": 0}'::jsonb;
  asked integer;
BEGIN
  SELECT * INTO j FROM harness.jobs WHERE id = p_job AND status = 'running' AND lease_token = p_token FOR UPDATE;
  IF NOT FOUND OR j.kind <> 'round_plan' OR jsonb_typeof(p_rounds) <> 'array' THEN RETURN 0; END IF;
  -- What this job already saved on an earlier run (a job can be run again after a crash) counts against what it was asked for.
  SELECT taken || coalesce(jsonb_object_agg(d.difficulty, d.n), '{}'::jsonb) INTO taken
    FROM (SELECT difficulty, count(*) AS n FROM harness.day_rounds WHERE plan_job_id = j.id GROUP BY difficulty) AS d;
  FOR r IN
    SELECT DISTINCT ON (x->>'subject_key')
           left(btrim(x->>'subject'), 120) AS subject, x->>'subject_key' AS subject_key, x->>'difficulty' AS difficulty,
           left(btrim(coalesce(x->>'hint', '')), 300) AS hint
      FROM jsonb_array_elements(p_rounds) AS x
     WHERE x->>'subject_key' ~ '^[a-z0-9]{2,120}$' AND length(btrim(coalesce(x->>'subject', ''))) >= 2
       AND x->>'difficulty' IN ('easy', 'medium', 'hard')
     LIMIT 60
  LOOP
    asked := CASE WHEN (j.input->'want'->>r.difficulty) ~ '^[0-9]{1,3}$' THEN (j.input->'want'->>r.difficulty)::integer ELSE 0 END;
    CONTINUE WHEN (taken->>r.difficulty)::integer >= asked;
    INSERT INTO harness.day_rounds (game, difficulty, subject, subject_key, hint, plan_job_id)
    VALUES (j.input->>'game', r.difficulty, r.subject, r.subject_key, r.hint, j.id)
    -- A round that was dropped only because a job gave up (an outage, not a verdict on the footballer) may be
    -- planned again; any other earlier round keeps the footballer taken.
    ON CONFLICT (game, subject_key) DO UPDATE
      SET status = 'planned', difficulty = EXCLUDED.difficulty, subject = EXCLUDED.subject, hint = EXCLUDED.hint,
          draft = NULL, checked = NULL, localized = NULL, note = NULL, plan_job_id = EXCLUDED.plan_job_id, updated_at = now()
      WHERE harness.day_rounds.status = 'dropped' AND harness.day_rounds.note LIKE '% gave up: %'
    RETURNING id INTO new_id;
    -- No row came back: the footballer is taken. new_id must not keep the last loop's value.
    IF NOT FOUND THEN new_id := NULL; END IF;
    IF new_id IS NOT NULL THEN
      INSERT INTO harness.jobs (kind, agent_slug, day_round_id, priority) VALUES ('round_write', p_writer, new_id, 3);
      n := n + 1;
      taken := jsonb_set(taken, ARRAY[r.difficulty], to_jsonb((taken->>r.difficulty)::integer + 1));
    END IF;
  END LOOP;
  RETURN n;
END;
$$;
REVOKE ALL ON FUNCTION harness.rounds_planned(uuid, uuid, jsonb, text) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.rounds_planned(uuid, uuid, jsonb, text) TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.claim_job(text, integer) TO service_role';
  END IF;
END $$;
DELETE FROM harness.policies WHERE key IN ('days.minuto.ahead', 'days.minuto.max_open_rounds', 'days.minuto.store');
-- The migration ledger: 150000 and 150001 run again on the next deploy that carries them (all of it re-runnable on
-- this rolled-back schema).
DO $$
BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version IN ('20261130150000', '20261130150001');
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
COMMIT;
-- After the commit, outside the locks above: the restored check is validated under a lock that lets reads and writes go on.
ALTER TABLE harness.day_rounds VALIDATE CONSTRAINT harness_day_rounds_game;
