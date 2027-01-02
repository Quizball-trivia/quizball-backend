SET LOCAL lock_timeout = '3s';
INSERT INTO harness.policies (key, value, note) VALUES
  ('days.pistas.judge.stored', 'false', 'Who Am I?: the Day Judge reads the clue ladders of stored days, two days a night. He only looks; what two readers of different makers call weak is written down.')
ON CONFLICT (key) DO NOTHING;
