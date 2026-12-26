-- Days of the daily games that were stored and made again before anybody played them (scripts/remake-days.ts): the day as
-- it was, so it can come back, and so the makers still know the facts a person loaded with it.
SET LOCAL lock_timeout = '3s';

CREATE TABLE harness.replaced_days (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  game            text NOT NULL,
  day             date NOT NULL,
  number          integer NOT NULL,
  content_version bigint NOT NULL,
  content         jsonb NOT NULL,
  -- its other columns, by name
  apart           jsonb,
  -- the rows kept elsewhere under its name (the game's ledger, what HQ had read of it), by table
  kept            jsonb NOT NULL DEFAULT '{}',
  -- the version of the day that took its place
  new_version     bigint NOT NULL,
  -- the file it was planned in
  plan            text NOT NULL,
  replaced_at     timestamptz NOT NULL DEFAULT now(),
  undone_at       timestamptz
);
CREATE INDEX harness_replaced_days_day ON harness.replaced_days (game, day, id);
ALTER TABLE harness.replaced_days ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON harness.replaced_days FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON harness.replaced_days TO service_role;
  END IF;
END $$;
