-- Friend duels take the good rounds of daily games played long ago (harness.duel-days.ts).
-- day_part: the day and the part of it the round was asked in ("2026-10-03:4"), as HQ names it; NULL for a round a
-- person loaded for duels only. held: why it is not asked whatever the reader says of it ('language', 'repeat').
-- twins: the rounds that ask the same, by item_id; only one of them is asked.
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.duel_pool ADD COLUMN IF NOT EXISTS day_part text, ADD COLUMN IF NOT EXISTS held text, ADD COLUMN IF NOT EXISTS twins text[] NOT NULL DEFAULT '{}';

-- The days friends' games have looked at, and as what: a day that has changed since is looked at again.
CREATE TABLE IF NOT EXISTS harness.past_days (
  game      text NOT NULL,
  day       date NOT NULL,
  version   text NOT NULL,
  looked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (game, day)
);
ALTER TABLE harness.past_days ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON harness.past_days TO service_role;
  END IF;
END $$;

INSERT INTO harness.policies (key, value, note) VALUES
  ('duels.past_days', 'false'::jsonb, 'Friend duels: whether they take the rounds of daily games played more than a month ago that the Quality Reader calls good.')
ON CONFLICT (key) DO NOTHING;
