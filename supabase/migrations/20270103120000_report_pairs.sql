ALTER TABLE public.game_reports ADD COLUMN refusal_pair_id text
  CHECK (refusal_pair_id IS NULL OR (kind = 'answer_right' AND refusal_pair_id ~ '^[a-f0-9]{24}$'));
INSERT INTO harness.policies (key, value, note) VALUES
  ('reports.answers.links', 'false'::jsonb, 'Let the facts machine link reported answers to their verdict in HQ.')
ON CONFLICT (key) DO NOTHING;
