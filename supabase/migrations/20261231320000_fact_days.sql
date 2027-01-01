-- What the football database's own machine says every night about stored boards of numbers (Darts 501, Top 10): which day
-- is wrong and why (harness.fact-days.ts). The game server has no match records and cannot know it. Private: it holds answers.
SET LOCAL lock_timeout = '3s';

CREATE TABLE harness.fact_days (
  game       text NOT NULL CHECK (game IN ('darts501', 'tenable')),
  day        date NOT NULL,
  -- the version of the day that was read: a day changed since needs a new word
  version    bigint NOT NULL,
  -- numbers held against the records, and those nothing sure can be said about
  checked    integer NOT NULL CHECK (checked >= 0),
  unsure     integer NOT NULL CHECK (unsure >= 0),
  -- [{kind, eid, name, has, is, by, why}], only what is proved; empty: nothing is wrong
  wrong      jsonb NOT NULL CHECK (jsonb_typeof(wrong) = 'array'),
  -- when the board was read from the game, and when it was said here
  read_at    timestamptz NOT NULL,
  said_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (game, day, version)
);
ALTER TABLE harness.fact_days ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.fact_days FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON harness.fact_days TO service_role;
  END IF;
END $$;

INSERT INTO harness.policies (key, value, note) VALUES
  ('hurt.most', '25'::jsonb, 'Stored days with an old mistake: when more than this many are called wrong at once, HQ makes none again by itself until a person has looked at the facts.'),
  ('hurt.darts501', 'true'::jsonb, 'Stored Darts 501 days: true lets HQ put right the numbers two families of sources prove wrong. It works only while hurt.auto is on.'),
  ('hurt.pistas_orders', '3'::jsonb, 'Stored Who Am I? days: how often in seven days new footballers are ordered only because a stored day has to change one. Failed orders count too. 0 orders none.')
ON CONFLICT (key) DO NOTHING;
UPDATE harness.policies SET note = 'Stored days with an old mistake: true makes them again without anybody asking, those of the next 10 days the same night and three later ones a day.' WHERE key = 'hurt.auto';
