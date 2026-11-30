-- Day Builder, third game (HQ): Minuto ("What Minute?").
-- A day there is ten famous goals (four easy, four medium, two hard) and the player guesses the minute of each. A
-- round of the builder is one goal. No model writes a goal or a minute: goals come from harness.minuto_candidates, a
-- private table of goals two sources already agree on, loaded per environment from the private content store
-- (scripts/minuto-candidates-load.ts). The Day Builder picks which candidates to use; the Fact Checker (another model
-- family) finds the official match centre and reports the minute without being shown ours, and code keeps the goal
-- only when the two are the same; the Localizer adds the names in the other languages and the Locale Checker reads
-- them. The backend puts ready goals together into the next day (through Minuto's own seed) and, when the duel pool
-- of a difficulty falls below its minimum, moves ready goals into the pool (through the pool seed). Both start off.

ALTER TABLE harness.day_rounds DROP CONSTRAINT IF EXISTS harness_day_rounds_game;
ALTER TABLE harness.day_rounds ADD CONSTRAINT harness_day_rounds_game CHECK (game IN ('pistas', 'ultimo', 'minuto'));

-- pooled: the round's goal went into the duel pool instead of a day (Minuto only).
ALTER TABLE harness.day_rounds DROP CONSTRAINT IF EXISTS day_rounds_status_check;
ALTER TABLE harness.day_rounds DROP CONSTRAINT IF EXISTS harness_day_rounds_status;
ALTER TABLE harness.day_rounds ADD CONSTRAINT harness_day_rounds_status
  CHECK (status IN ('planned', 'written', 'checked', 'localized', 'ready', 'used', 'pooled', 'dropped'));
DROP INDEX IF EXISTS harness.harness_day_rounds_open;
CREATE INDEX harness_day_rounds_open ON harness.day_rounds (game, status, difficulty) WHERE status NOT IN ('used', 'pooled', 'dropped');

-- The goals HQ may use. Holds answers (the minute): server-only, like every harness table.
CREATE TABLE harness.minuto_candidates (
  -- The goal's id with its hyphen removed: the key a round is planned under (harness.day_rounds.subject_key), once.
  key          text PRIMARY KEY CHECK (key ~ '^[a-z0-9]{2,120}$'),
  -- A whole goal as Minuto stores it (src/modules/minuto/minuto.goal.ts), validated by the loader with the seed's checks.
  goal         jsonb NOT NULL CHECK (jsonb_typeof(goal) = 'object'),
  goal_id      text NOT NULL UNIQUE,
  fingerprint  text NOT NULL UNIQUE,
  tier         text NOT NULL CHECK (tier IN ('easy', 'medium', 'hard')),
  -- How famous the goal is (the private pipeline's ranking): the most famous are offered first.
  fame         real NOT NULL DEFAULT 0,
  -- The pages behind the goal, for a person reading the round.
  sources      jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(sources) = 'array'),
  -- Which sources agreed on it before HQ (e.g. wikipedia_en, transfermarkt).
  checks       text[] NOT NULL DEFAULT '{}',
  -- The minute in official match data (UEFA, FIFA, CONMEBOL's feed), found by the private pipeline: {minute, source,
  -- data, method}. A candidate is loaded only when it is the goal's minute.
  official     jsonb NOT NULL CHECK (jsonb_typeof(official) = 'object' AND official->'minute' = goal->'minute'),
  loaded_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (goal->>'id' = goal_id AND goal->>'fingerprint' = fingerprint AND goal->>'tier' = tier AND replace(goal_id, '-', '') = key)
);
ALTER TABLE harness.minuto_candidates ENABLE ROW LEVEL SECURITY;
CREATE INDEX harness_minuto_candidates_tier ON harness.minuto_candidates (tier, fame DESC);

-- rounds_planned as in 20261128130000_harness_day_rounds.sql, plus the Minuto rule.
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
    -- Minuto: a round is a goal the job offered, of that goal's difficulty, and nothing else (a worker that does not
    -- know Minuto, or a planner that names its own goal, saves nothing).
    IF j.input->>'game' = 'minuto' THEN
      CONTINUE WHEN NOT (coalesce(j.input->'candidates', '[]'::jsonb) @> jsonb_build_array(jsonb_build_object('key', r.subject_key, 'tier', r.difficulty)));
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM harness.minuto_candidates c WHERE c.key = r.subject_key AND c.tier = r.difficulty);
    END IF;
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

INSERT INTO harness.policies (key, value, note) VALUES
  ('days.minuto.ahead', '21'::jsonb, 'Minuto: how many days after today should already be stored. The Day Builder works until this many are.'),
  ('days.minuto.max_open_rounds', '40'::jsonb, 'Minuto: the most goals that may be on their way (planned to ready) at one time.'),
  -- Starts off, like every game: the first goals are read by a person before any day is stored from them.
  ('days.minuto.store', 'false'::jsonb, 'Minuto: whether finished goals are put together into days and stored for players. Off = goals are made and wait.'),
  ('days.minuto.pool_store', 'false'::jsonb, 'Minuto: whether finished goals top up the duel pool when a difficulty falls below its minimum. Off = the pool is left alone.'),
  -- A duel puts the goals of the last 40 matches of its two players last: 41 deals (3 easy, 4 medium, 3 hard) leave one
  -- fresh deal after those.
  ('days.minuto.pool_min', '{"easy": 123, "medium": 164, "hard": 123}'::jsonb, 'Minuto: the fewest enabled duel-pool goals of each difficulty. Below it, finished goals move into the pool (when pool_store is on).')
ON CONFLICT (key) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT ALL ON harness.minuto_candidates TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.rounds_planned(uuid, uuid, jsonb, text) TO service_role';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON harness.minuto_candidates FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON harness.minuto_candidates FROM authenticated';
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
