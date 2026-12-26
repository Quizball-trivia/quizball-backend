-- One limit for all paid calls on goals (harness.goal-boards.ts), here and not in the server, so that no loop can spend
-- without end: every run of a goal's job is counted when it starts, and over the limit it does not start.
-- What was spent before is counted by 20261228200100, on its own.
-- And one turn for a goal and the marks on it, so that a goal never goes into the game past a bad mark that is being written.
SET LOCAL lock_timeout = '3s';

-- No link to the goal or the run: what was spent stays counted when they are gone, and when this is rolled back.
CREATE TABLE IF NOT EXISTS harness.goal_calls (
  id       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id   uuid NOT NULL UNIQUE,
  goal_id  uuid NOT NULL,
  kind     text NOT NULL,
  -- A drawing made again for the gate, not for a person.
  repair   boolean NOT NULL DEFAULT false,
  at       timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS harness_goal_calls_goal ON harness.goal_calls (goal_id);
CREATE INDEX IF NOT EXISTS harness_goal_calls_at ON harness.goal_calls (at);
ALTER TABLE harness.goal_calls ENABLE ROW LEVEL SECURITY;

INSERT INTO harness.policies (key, value, note) VALUES
  ('goals.calls_per_goal', '25'::jsonb, 'Goal maker: how many AI calls may go into one goal in its whole life, all steps and repeats together. After that it waits for a person.'),
  ('goals.calls_per_day', '60'::jsonb, 'Goal maker: how many AI calls all goals together may use in one day (Georgia time).')
ON CONFLICT (key) DO NOTHING;

-- Without its rule the first numbers hold.
CREATE FUNCTION harness.goal_calls_most(p_key text) RETURNS integer LANGUAGE sql STABLE SET search_path = harness, pg_temp AS $$
  SELECT coalesce((SELECT (value #>> '{}')::int FROM harness.policies WHERE key = p_key), CASE p_key WHEN 'goals.calls_per_goal' THEN 25 WHEN 'goals.calls_per_day' THEN 60 WHEN 'goals.repairs_per_day' THEN 2 ELSE 0 END);
$$;
CREATE FUNCTION harness.goal_calls_today() RETURNS integer LANGUAGE sql STABLE SET search_path = harness, pg_temp AS $$
  SELECT count(*)::int FROM harness.goal_calls WHERE at >= date_trunc('day', now() AT TIME ZONE 'Asia/Tbilisi') AT TIME ZONE 'Asia/Tbilisi';
$$;
-- The goals an agent began to draw again for the gate today.
CREATE FUNCTION harness.goal_repairs_today() RETURNS SETOF uuid LANGUAGE sql STABLE SET search_path = harness, pg_temp AS $$
  SELECT DISTINCT goal_id FROM harness.goal_calls WHERE repair AND at >= date_trunc('day', now() AT TIME ZONE 'Asia/Tbilisi') AT TIME ZONE 'Asia/Tbilisi';
$$;

CREATE FUNCTION harness.goal_call_counted() RETURNS trigger LANGUAGE plpgsql SET search_path = harness, pg_temp AS $$
DECLARE
  v_goal uuid;
  v_kind text;
  v_gate boolean;
  v_repair boolean;
BEGIN
  -- What is the gate's own work says so itself: an older server sends a person's request without a word, and it is taken as that.
  SELECT b.goal_id, j.kind, j.kind IN ('goal_read', 'goal_look') OR j.input ? 'gate' INTO v_goal, v_kind, v_gate FROM harness.jobs j LEFT JOIN harness.goal_boards b ON b.id::text = j.input ->> 'board' WHERE j.id = NEW.job_id AND starts_with(j.kind, 'goal_');
  IF v_kind IS NULL THEN RETURN NEW; END IF;
  IF v_goal IS NULL THEN RAISE EXCEPTION 'goal calls: this job names no goal' USING ERRCODE = 'P0001'; END IF;
  -- First its turn, then the switches: one that was turned while it waited counts.
  PERFORM pg_advisory_xact_lock(hashtext('harness_goal_calls'));
  IF (SELECT value FROM harness.policies WHERE key = 'goals.on') IS DISTINCT FROM 'true'::jsonb THEN RAISE EXCEPTION 'goal calls: the Goal maker is switched off' USING ERRCODE = 'P0001'; END IF;
  IF v_gate AND (SELECT value FROM harness.policies WHERE key = 'goals.auto') IS DISTINCT FROM 'true'::jsonb THEN RAISE EXCEPTION 'goal calls: the gate is switched off' USING ERRCODE = 'P0001'; END IF;
  v_repair := v_gate AND v_kind = 'goal_draw';
  IF v_repair AND (SELECT count(*) FROM harness.goal_repairs_today() AS g WHERE g <> v_goal) >= harness.goal_calls_most('goals.repairs_per_day') THEN RAISE EXCEPTION 'goal calls: the most repairs for one day are begun' USING ERRCODE = 'P0001'; END IF;
  IF (SELECT count(*) FROM harness.goal_calls WHERE goal_id = v_goal) >= harness.goal_calls_most('goals.calls_per_goal') THEN RAISE EXCEPTION 'goal calls: the most for one goal are used up' USING ERRCODE = 'P0001'; END IF;
  IF harness.goal_calls_today() >= harness.goal_calls_most('goals.calls_per_day') THEN RAISE EXCEPTION 'goal calls: the most for one day are used up' USING ERRCODE = 'P0001'; END IF;
  INSERT INTO harness.goal_calls (run_id, goal_id, kind, repair) VALUES (NEW.id, v_goal, v_kind, v_repair);
  RETURN NEW;
END;
$$;
CREATE TRIGGER goal_call_counted BEFORE INSERT ON harness.runs FOR EACH ROW WHEN (NEW.job_id IS NOT NULL) EXECUTE FUNCTION harness.goal_call_counted();

-- As in 20261226203000, and it keeps who ran the model too: the gate wants two makes, by the run and not by what an answer says.
CREATE OR REPLACE FUNCTION harness.goal_done(p_job uuid, p_token uuid, p_run uuid, p_answer jsonb)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = harness, pg_temp
AS $$
DECLARE
  j harness.jobs;
  p_model text;
  p_provider text;
BEGIN
  SELECT * INTO j FROM harness.jobs WHERE id = p_job AND starts_with(kind, 'goal_') FOR UPDATE;
  IF NOT FOUND OR j.status <> 'running' OR j.lease_token IS DISTINCT FROM p_token OR j.lease_until <= clock_timestamp() THEN RETURN false; END IF;
  SELECT r.model, r.provider INTO p_model, p_provider FROM harness.runs r
   WHERE r.id = p_run AND r.job_id = p_job AND r.agent_slug = j.agent_slug AND r.status = 'succeeded' AND r.started_at >= j.started_at;
  IF p_model IS NULL OR jsonb_typeof(p_answer) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  UPDATE harness.goal_boards SET answer = p_answer || jsonb_build_object('model', left(p_model, 80), 'provider', p_provider), updated_at = now()
   WHERE job_id = p_job AND state = substr(j.kind, 6);
  RETURN FOUND;
END;
$$;

-- An older server knows less than this one, also when a person puts a goal in: it compares no bytes, does not look which
-- part of the clip is played, and does not show every note. So a goal goes into the game only from a server that names this
-- gate, and with a clip that has its bytes in its name. A gate that asks for more gets the next number. The name counts for
-- one time only: it goes when the goal leaves the game, whichever server takes it out.
CREATE FUNCTION harness.goal_gate_version() RETURNS integer LANGUAGE sql IMMUTABLE SET search_path = harness, pg_temp AS $$ SELECT 2 $$;
CREATE FUNCTION harness.goal_gate_only() RETURNS trigger LANGUAGE plpgsql SET search_path = harness, pg_temp AS $$
BEGIN
  IF NEW.state <> 'live' THEN NEW.said := NEW.said - 'gate_version'; RETURN NEW; END IF;
  IF NEW.said ->> 'gate_version' IS DISTINCT FROM harness.goal_gate_version()::text OR NEW.clip !~ '^https://[a-z0-9]+\.supabase\.co/storage/v1/object/public/goal-clips/[a-z0-9_-]+-[0-9a-f]{64}\.mp4$' THEN
    RAISE EXCEPTION 'goal gate: this server is older than the database and may not put a goal in the game; try again in half an hour' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER goal_gate_only BEFORE UPDATE OF state ON harness.goal_boards FOR EACH ROW WHEN ((NEW.state = 'live') <> (OLD.state = 'live')) EXECUTE FUNCTION harness.goal_gate_only();

-- Whoever writes or takes back a mark on a goal waits until a server that is putting that goal in the game is done, and
-- the other way round (badMarks in harness.goal-boards.ts).
CREATE FUNCTION harness.goal_mark_turn() RETURNS trigger LANGUAGE plpgsql SET search_path = harness, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('harness_goal_mark:' || NEW.item_id));
  RETURN NEW;
END;
$$;
CREATE TRIGGER goal_mark_turn BEFORE INSERT OR UPDATE ON harness.content_marks FOR EACH ROW WHEN (NEW.game = 'guess-the-goal') EXECUTE FUNCTION harness.goal_mark_turn();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON harness.goal_calls TO service_role;
    GRANT EXECUTE ON FUNCTION harness.goal_calls_most(text), harness.goal_calls_today(), harness.goal_repairs_today(), harness.goal_gate_version() TO service_role;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
