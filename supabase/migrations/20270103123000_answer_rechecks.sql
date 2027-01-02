ALTER TABLE harness.answer_finds ADD COLUMN recheck jsonb;
INSERT INTO harness.policies (key, value, note) VALUES
  ('answer_tester.recheck', 'false'::jsonb, 'Ask the other maker before adding spellings. Send agreed facts to the facts machine only.'),
  ('answer_tester.recheck_per_day', '4'::jsonb, 'Maximum packets in 24 hours, within the refusal readers budget.')
ON CONFLICT (key) DO NOTHING;
