-- Darts 501 with friends takes the good boards of days played long ago (harness.room-days.ts).
INSERT INTO harness.policies (key, value, note) VALUES
  ('rooms.past_days', 'false'::jsonb, 'Darts 501 with friends: whether it takes the boards of days played more than a month ago that the Quality Reader calls good. Matches that count never get them: anybody can open an old day with its answers.')
ON CONFLICT (key) DO NOTHING;
