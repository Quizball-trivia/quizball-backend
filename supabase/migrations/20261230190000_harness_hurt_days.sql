-- Stored days still to come that today's facts say are wrong (harness.days.hurt.ts): found at night, made again when a person asks. Private: it says what is wrong, so it holds answers.
SET LOCAL lock_timeout = '3s';

CREATE TABLE IF NOT EXISTS harness.hurt_days (
  game       text NOT NULL,
  day        date NOT NULL,
  -- the version of the day the mistake is in
  version    bigint NOT NULL,
  what       text[] NOT NULL,
  -- "gone": the facts changed back, or the day was changed; "person": HQ could not make it again by itself
  state      text NOT NULL DEFAULT 'found' CHECK (state IN ('found', 'asked', 'done', 'person', 'gone')),
  -- the new day while it is on its way, as harness.days.remake.ts plans it
  plan       jsonb,
  -- the plan that put it in place: what undo goes by
  plan_id    text,
  tries      smallint NOT NULL DEFAULT 0,
  note       text NOT NULL DEFAULT '',
  found_at   timestamptz NOT NULL DEFAULT now(),
  asked_at   timestamptz,
  asked_by   text,
  -- a server works on it until then, under this number: one that wakes up later finds another number and changes nothing
  busy_until timestamptz,
  claim      uuid,
  -- what the day said when its plan was made, and once it is made again what the new one says: a version can stay when words change
  hash       text,
  changed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (game, day, version)
);
ALTER TABLE harness.hurt_days ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.hurt_days FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON harness.hurt_days TO service_role;
  END IF;
END $$;

INSERT INTO harness.policies (key, value, note) VALUES
  ('hurt.auto', 'false'::jsonb, 'Stored days with an old mistake: true makes up to three a day again without anybody asking.')
ON CONFLICT (key) DO NOTHING;
