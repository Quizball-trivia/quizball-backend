-- What the team asks for in a daily game (harness.wishes.ts): the next free days about one country, or footballers of a
-- kind for Who Am I?. The game's own maker takes it from here.
SET LOCAL lock_timeout = '3s';

CREATE TABLE harness.day_wishes (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  game         text NOT NULL,
  market       text,                                       -- markets.code; null: for everybody
  about        text NOT NULL DEFAULT '' CHECK (char_length(about) <= 300),
  amount       integer NOT NULL CHECK (amount BETWEEN 1 AND 20),
  state        text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'cancelled')),
  requested_by text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  cancelled_at timestamptz
);
CREATE INDEX harness_day_wishes_game ON harness.day_wishes (game, created_at DESC);
ALTER TABLE harness.day_wishes ENABLE ROW LEVEL SECURITY;

-- The days given to a wish. A day belongs to one wish at most.
CREATE TABLE harness.day_wish_days (
  game    text NOT NULL,
  day     date NOT NULL,
  wish_id uuid NOT NULL REFERENCES harness.day_wishes (id) ON DELETE CASCADE,
  -- Too little about the country was left, so the day is like any other.
  plain   boolean NOT NULL DEFAULT false,
  PRIMARY KEY (game, day)
);
CREATE INDEX harness_day_wish_days_wish ON harness.day_wish_days (wish_id);
ALTER TABLE harness.day_wish_days ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON harness.day_wishes, harness.day_wish_days FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON harness.day_wishes, harness.day_wish_days TO service_role;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
