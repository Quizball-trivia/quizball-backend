SET LOCAL lock_timeout = '3s';

-- A day stored below its maker's own bar, by the version that was stored.
CREATE TABLE harness.weak_days (
  game     text NOT NULL,
  day      date NOT NULL,
  version  text NOT NULL,
  why      text NOT NULL,
  noted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (game, day)
);
ALTER TABLE harness.weak_days ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.weak_days FROM PUBLIC, anon, authenticated;

INSERT INTO harness.policies (key, value, note) VALUES
  ('days.weak.line', 'false', 'HQ says how many stored days of the next 30 were stored below their maker''s own bar.')
ON CONFLICT (key) DO NOTHING;
