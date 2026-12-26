-- One limit for all paid calls on goals (harness.goal-boards.ts), here and not in the server, so that no loop can spend
-- without end: every run of a goal's job is counted when it starts, and over the limit it does not start.
-- And one turn for a goal and the marks on it, so that a goal never goes into the game past a bad mark that is being written.
SET LOCAL lock_timeout = '3s';

-- No link to the goal or the run: what was spent stays counted when they are gone.
CREATE TABLE harness.goal_calls (
  id       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  goal_id  uuid NOT NULL,
  kind     text NOT NULL,
  at       timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX harness_goal_calls_goal ON harness.goal_calls (goal_id);
CREATE INDEX harness_goal_calls_at ON harness.goal_calls (at);
ALTER TABLE harness.goal_calls ENABLE ROW LEVEL SECURITY;

INSERT INTO harness.policies (key, value, note) VALUES
  ('goals.calls_per_goal', '25'::jsonb, 'Goal maker: how many AI calls may go into one goal in its whole life, all steps and repeats together. After that it waits for a person.'),
  ('goals.calls_per_day', '60'::jsonb, 'Goal maker: how many AI calls all goals together may use in one day (Georgia time).')
ON CONFLICT (key) DO NOTHING;

-- Without its rule the first numbers hold.
CREATE FUNCTION harness.goal_calls_most(p_key text) RETURNS integer LANGUAGE sql STABLE SET search_path = harness, pg_temp AS $$
  SELECT coalesce((SELECT (value #>> '{}')::int FROM harness.policies WHERE key = p_key), CASE p_key WHEN 'goals.calls_per_goal' THEN 25 WHEN 'goals.calls_per_day' THEN 60 ELSE 0 END);
$$;
CREATE FUNCTION harness.goal_calls_today() RETURNS integer LANGUAGE sql STABLE SET search_path = harness, pg_temp AS $$
  SELECT count(*)::int FROM harness.goal_calls WHERE at >= date_trunc('day', now() AT TIME ZONE 'Asia/Tbilisi') AT TIME ZONE 'Asia/Tbilisi';
$$;

CREATE FUNCTION harness.goal_call_counted() RETURNS trigger LANGUAGE plpgsql SET search_path = harness, pg_temp AS $$
DECLARE
  v_goal uuid;
  v_kind text;
BEGIN
  SELECT b.goal_id, j.kind INTO v_goal, v_kind FROM harness.jobs j LEFT JOIN harness.goal_boards b ON b.id::text = j.input ->> 'board' WHERE j.id = NEW.job_id AND starts_with(j.kind, 'goal_');
  IF v_kind IS NULL THEN RETURN NEW; END IF;
  IF v_goal IS NULL THEN RAISE EXCEPTION 'goal calls: this job names no goal' USING ERRCODE = 'P0001'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('harness_goal_calls'));
  IF (SELECT count(*) FROM harness.goal_calls WHERE goal_id = v_goal) >= harness.goal_calls_most('goals.calls_per_goal') THEN RAISE EXCEPTION 'goal calls: the most for one goal are used up' USING ERRCODE = 'P0001'; END IF;
  IF harness.goal_calls_today() >= harness.goal_calls_most('goals.calls_per_day') THEN RAISE EXCEPTION 'goal calls: the most for one day are used up' USING ERRCODE = 'P0001'; END IF;
  INSERT INTO harness.goal_calls (goal_id, kind) VALUES (v_goal, v_kind);
  RETURN NEW;
END;
$$;
CREATE TRIGGER goal_call_counted BEFORE INSERT ON harness.runs FOR EACH ROW WHEN (NEW.job_id IS NOT NULL) EXECUTE FUNCTION harness.goal_call_counted();

-- What went into the goals before.
INSERT INTO harness.goal_calls (goal_id, kind, at)
SELECT b.goal_id, j.kind, r.started_at FROM harness.jobs j JOIN harness.runs r ON r.job_id = j.id JOIN harness.goal_boards b ON b.id::text = j.input ->> 'board' WHERE starts_with(j.kind, 'goal_');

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
    GRANT EXECUTE ON FUNCTION harness.goal_calls_most(text), harness.goal_calls_today() TO service_role;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
