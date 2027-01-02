INSERT INTO harness.policies (key, value, note) VALUES
  ('labels.stat_sniper', 'false', 'Learn Closest Wins levels from finished member attempts. Use changes from the next UTC day.'),
  ('labels.missing_xi', 'false', 'Learn Missing XI levels from finished member attempts. Use changes from the next UTC day.')
ON CONFLICT (key) DO NOTHING;

-- Carried by the existing config read. No extra request from a player until the first correction.
ALTER TABLE public.daily_challenge_configs ADD COLUMN has_learned_levels boolean NOT NULL DEFAULT false;
