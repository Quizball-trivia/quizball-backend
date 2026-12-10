-- Daily Tic Tac Toe comes into HQ: its day is one board from the pool the online game already plays, so HQ picks
-- the missing days itself (harness.days.grid.ts), with the same care as the hand script: a board is reserved,
-- checked against live matches and only then published. A stored day is never changed.

INSERT INTO harness.policies (key, value, note) VALUES
  ('days.grid-daily.ahead', '30'::jsonb, 'Daily Tic Tac Toe: how many days after today should already be stored. HQ picks the missing boards itself.'),
  ('days.grid-daily.store', 'true'::jsonb, 'Daily Tic Tac Toe: whether HQ stores the days it picks. Off = no new days are added.'),
  ('days.grid-daily.min-score', '0.55'::jsonb, 'Daily Tic Tac Toe: the lowest difficulty score a board may have to be a daily (0 to 1; higher = easier to finish alone).')
ON CONFLICT (key) DO NOTHING;
