-- Everything that makes, checks or loads game content outside HQ's own agents (timers, loops, server sweepers):
-- whether it may run, and what it last said. What each one is lives in the code (harness.makers.ts); a row appears
-- here the first time one is switched or reports.
--   makers      the switch and the last word of each one
--   maker_runs  its finished runs, kept for 60 days
CREATE TABLE harness.makers (
  id            text PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9-]{1,60}$'),
  -- Off = no new run. A run in progress ends by itself.
  on_switch     boolean NOT NULL DEFAULT true,
  switched_by   text,
  switched_at   timestamptz,
  -- "Run now": asked in HQ, cleared by the machine that takes it.
  run_asked_at  timestamptz,
  -- The first time its machine asked "may I run?": before that a switch would change nothing.
  connected_at  timestamptz,
  seen_at       timestamptz,
  started_at    timestamptz,
  -- The run that started last, as its machine names it: its end closes it, whatever the clocks say.
  run_key       text,
  finished_at   timestamptz,
  -- nothing: it ran without an error and brought nothing in.
  result        text CHECK (result IN ('ok', 'failed', 'nothing')),
  last_ok_at    timestamptz,
  says          text NOT NULL DEFAULT '' CHECK (length(says) <= 300)
);
ALTER TABLE harness.makers ENABLE ROW LEVEL SECURITY;

CREATE TABLE harness.maker_runs (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  maker_id     text NOT NULL REFERENCES harness.makers(id) ON DELETE CASCADE,
  run_key      text,
  finished_at  timestamptz NOT NULL,
  result       text NOT NULL CHECK (result IN ('ok', 'failed', 'nothing')),
  says         text NOT NULL DEFAULT '' CHECK (length(says) <= 300),
  -- A machine that sends the same report twice leaves one line.
  UNIQUE (maker_id, run_key),
  UNIQUE (maker_id, finished_at)
);
ALTER TABLE harness.maker_runs ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT ALL ON harness.makers, harness.maker_runs TO service_role';
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
