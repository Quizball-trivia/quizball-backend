SET LOCAL lock_timeout = '3s';
INSERT INTO harness.policies (key, value, note) VALUES
  ('days.tenable.judge.stored', 'false', 'Top 10: the Day Judge reads days stored before he began, four a night. He only looks; what two readers of different makers call weak is written down.')
ON CONFLICT (key) DO NOTHING;
