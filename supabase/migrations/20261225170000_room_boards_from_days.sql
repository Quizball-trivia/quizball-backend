-- Darts 501 with friends and online takes the good boards of days played long ago (harness.room-days.ts).
INSERT INTO harness.policies (key, value, note) VALUES
  ('rooms.past_days', 'false'::jsonb, 'Darts 501 with friends and online: whether it takes the boards of days played more than a month ago that the Quality Reader calls good.')
ON CONFLICT (key) DO NOTHING;
