-- Friend duels take the good rounds of daily games played long ago (harness.duel-days.ts).
-- day_part: the day and the part of it the round was asked in ("2026-10-03:4"), as HQ names it; NULL for a round a
-- person loaded for duels only. held: why it is not asked whatever the reader says of it ('language', 'repeat').
ALTER TABLE public.duel_pool ADD COLUMN IF NOT EXISTS day_part text, ADD COLUMN IF NOT EXISTS held text;

INSERT INTO harness.policies (key, value, note) VALUES
  ('duels.past_days', 'false'::jsonb, 'Friend duels: whether they take the rounds of daily games played more than a month ago that the Quality Reader calls good.')
ON CONFLICT (key) DO NOTHING;
