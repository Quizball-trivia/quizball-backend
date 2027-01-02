INSERT INTO harness.policies (key, value, note) VALUES
  ('reports.words.retry', 'false'::jsonb, 'Try missed written reports again within reader limits. Serve the oldest reports still within a day first, then the backlog.')
ON CONFLICT (key) DO NOTHING;
