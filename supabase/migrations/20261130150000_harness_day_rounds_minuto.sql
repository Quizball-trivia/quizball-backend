-- Day Builder, third game (HQ): Minuto ("What Minute?").
-- A day there is ten famous goals (four easy, four medium, two hard) and the player guesses the minute of each. A
-- round of the builder is one goal. No model writes a goal or a minute: goals come from harness.minuto_candidates, a
-- private table of goals two sources already agree on, loaded per environment from the private content store
-- (scripts/minuto-candidates-load.ts). The Day Builder picks which candidates to use; the Fact Checker (another model
-- family) finds the official match centre and reports the minute without being shown ours, and code keeps the goal
-- only when the two are the same; the Localizer adds the names in the other languages and the Locale Checker reads
-- them. The backend puts ready goals together into the next day (through Minuto's own seed). Storing starts off.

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
  official     jsonb NOT NULL CHECK (jsonb_typeof(official) = 'object'),
  loaded_at    timestamptz NOT NULL DEFAULT now(),
  -- A CHECK passes when it comes out NULL (a missing key): every part is required to be there, and of its type.
  CONSTRAINT harness_minuto_candidates_goal CHECK ((
    jsonb_typeof(goal->'id') = 'string' AND jsonb_typeof(goal->'fingerprint') = 'string' AND jsonb_typeof(goal->'tier') = 'string'
    AND goal->>'id' = goal_id AND goal->>'fingerprint' = fingerprint AND goal->>'tier' = tier AND replace(goal_id, '-', '') = key
    AND jsonb_typeof(goal->'date') = 'string' AND jsonb_typeof(goal->'comp') = 'string'
    AND jsonb_typeof(goal #> '{home,name,en}') = 'string' AND jsonb_typeof(goal #> '{away,name,en}') = 'string'
    AND jsonb_typeof(goal #> '{scorer,name,en}') = 'string'
    AND jsonb_typeof(goal #> '{minute,base}') = 'number' AND jsonb_typeof(goal #> '{minute,added}') = 'number'
  ) IS TRUE),
  -- The official minute is the goal's, base and added time each, and the official page is named.
  CONSTRAINT harness_minuto_candidates_official CHECK ((
    official #> '{minute,base}' = goal #> '{minute,base}' AND official #> '{minute,added}' = goal #> '{minute,added}'
    AND jsonb_typeof(official->'source') = 'string' AND official->>'source' ~ '^https://[^/\s.]+(\.[^/\s.]+)+(/|$)'
  ) IS TRUE)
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
  cap integer;
  open_now integer := 0;
BEGIN
  -- Minuto: the build lock first, before the job's row (the order the rollback and every builder take them in): no day
  -- is being built while goals are planned, since it counts goals planned and candidates left.
  IF (SELECT input->>'game' FROM harness.jobs WHERE id = p_job) = 'minuto' THEN
    PERFORM pg_advisory_xact_lock(hashtext('harness_day_build'), hashtext('minuto'));
  END IF;
  SELECT * INTO j FROM harness.jobs WHERE id = p_job AND status = 'running' AND lease_token = p_token FOR UPDATE;
  IF NOT FOUND OR j.kind <> 'round_plan' OR jsonb_typeof(p_rounds) <> 'array' THEN RETURN 0; END IF;
  -- Minuto: the open-round limit as it is now (it may have been lowered since the order was made), held until the rows
  -- are saved; what is on its way counts against it, on every run of the job.
  IF j.input->>'game' = 'minuto' THEN
    SELECT CASE WHEN jsonb_typeof(value) = 'number' AND (value::text)::numeric >= 0 THEN floor((value::text)::numeric)::integer END
      INTO cap FROM harness.policies WHERE key = 'days.minuto.max_open_rounds' FOR SHARE;
    cap := coalesce(cap, 40);
    -- The limit counts the goals being made (planned, not ready yet): ready goals wait for a day (see minutoOrder).
    SELECT count(*) INTO open_now FROM harness.day_rounds
     WHERE game = 'minuto' AND status IN ('planned', 'written', 'checked', 'localized');
  END IF;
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
      EXIT WHEN open_now >= cap;
      CONTINUE WHEN NOT (coalesce(j.input->'candidates', '[]'::jsonb) @> jsonb_build_array(jsonb_build_object('key', r.subject_key, 'tier', r.difficulty)));
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM harness.minuto_candidates c WHERE c.key = r.subject_key AND c.tier = r.difficulty);
    END IF;
    INSERT INTO harness.day_rounds (game, difficulty, subject, subject_key, hint, plan_job_id)
    VALUES (j.input->>'game', r.difficulty, r.subject, r.subject_key, r.hint, j.id)
    -- A round that was dropped only because a job gave up (an outage, not a verdict on the footballer), or a Minuto
    -- goal released because it clashed, may be planned again; any other earlier round keeps the footballer taken.
    ON CONFLICT (game, subject_key) DO UPDATE
      SET status = 'planned', difficulty = EXCLUDED.difficulty, subject = EXCLUDED.subject, hint = EXCLUDED.hint,
          draft = NULL, checked = NULL, localized = NULL, note = NULL, plan_job_id = EXCLUDED.plan_job_id, updated_at = now()
      WHERE harness.day_rounds.status = 'dropped'
        AND (harness.day_rounds.note LIKE '% gave up: %'
             -- Minuto: a goal released only because it clashed with the goals waiting (harness.days.minuto.ts, RELEASED).
             OR (harness.day_rounds.game = 'minuto' AND harness.day_rounds.note LIKE 'released: %'))
    RETURNING id INTO new_id;
    -- No row came back: the footballer is taken. new_id must not keep the last loop's value.
    IF NOT FOUND THEN new_id := NULL; END IF;
    IF new_id IS NOT NULL THEN
      INSERT INTO harness.jobs (kind, agent_slug, day_round_id, priority) VALUES ('round_write', p_writer, new_id, 3);
      n := n + 1;
      open_now := open_now + 1;
      taken := jsonb_set(taken, ARRAY[r.difficulty], to_jsonb((taken->>r.difficulty)::integer + 1));
    END IF;
  END LOOP;
  RETURN n;
END;
$$;
REVOKE ALL ON FUNCTION harness.rounds_planned(uuid, uuid, jsonb, text) FROM PUBLIC;

-- A worker claims only the Day Builder jobs of games it knows (p_games): a worker that does not know Minuto would
-- treat a Minuto round as one of another game (write it as a footballer's clues), and its verdict would drop a goal
-- for good. claim_job(p_worker, p_lease_seconds), the call every older worker makes, knows Football Clues and Último.
-- Otherwise as in 20261125120000_harness_core.sql.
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

INSERT INTO harness.policies (key, value, note) VALUES
  ('days.minuto.ahead', '21'::jsonb, 'Minuto: how many days after today should already be stored. The Day Builder works until this many are.'),
  ('days.minuto.max_open_rounds', '40'::jsonb, 'Minuto: the most goals that may be being made (planned, not ready yet) at one time.'),
  -- Starts off, like every game: the first goals are read by a person before any day is stored from them.
  ('days.minuto.store', 'false'::jsonb, 'Minuto: whether finished goals are put together into days and stored for players. Off = goals are made and wait.')
ON CONFLICT (key) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT ALL ON harness.minuto_candidates TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.rounds_planned(uuid, uuid, jsonb, text) TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.claim_job(text, integer, text[]) TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.claim_job(text, integer) TO service_role';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON harness.minuto_candidates FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON harness.minuto_candidates FROM authenticated';
  END IF;
END $$;

-- Last, so the rounds are locked for as short a time as possible. The check is swapped NOT VALID: the table is locked
-- for the swap only, not for a scan. It holds for every new row at once; old rows are validated in 20261130150001
-- (under a lock that lets reads and writes go on).
ALTER TABLE harness.day_rounds
  DROP CONSTRAINT IF EXISTS harness_day_rounds_game,
  ADD CONSTRAINT harness_day_rounds_game CHECK (game IN ('pistas', 'ultimo', 'minuto')) NOT VALID;

NOTIFY pgrst, 'reload schema';
