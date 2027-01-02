SET LOCAL lock_timeout = '3s';
INSERT INTO harness.policies (key, value, note) VALUES
  ('days.weak.line', 'false', 'HQ says how many stored days of the next 30 were stored below their maker''s own bar.')
ON CONFLICT (key) DO NOTHING;
