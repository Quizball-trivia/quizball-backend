-- Days and pool goals already stored stay: they passed Minuto's own seeds and are recorded in its ledger.
DELETE FROM harness.jobs WHERE kind = 'round_plan' AND input->>'game' = 'minuto';
DELETE FROM harness.day_rounds WHERE game = 'minuto';
DROP TABLE IF EXISTS harness.minuto_candidates;
ALTER TABLE harness.day_rounds DROP CONSTRAINT IF EXISTS harness_day_rounds_game;
ALTER TABLE harness.day_rounds ADD CONSTRAINT harness_day_rounds_game CHECK (game IN ('pistas', 'ultimo'));
ALTER TABLE harness.day_rounds DROP CONSTRAINT IF EXISTS harness_day_rounds_status;
ALTER TABLE harness.day_rounds ADD CONSTRAINT harness_day_rounds_status
  CHECK (status IN ('planned', 'written', 'checked', 'localized', 'ready', 'used', 'dropped'));
DROP INDEX IF EXISTS harness.harness_day_rounds_open;
CREATE INDEX harness_day_rounds_open ON harness.day_rounds (game, status, difficulty) WHERE status NOT IN ('used', 'dropped');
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
  END IF;
END $$;
DELETE FROM harness.policies WHERE key IN ('days.minuto.ahead', 'days.minuto.max_open_rounds', 'days.minuto.store', 'days.minuto.pool_store', 'days.minuto.pool_min');

NOTIFY pgrst, 'reload schema';
