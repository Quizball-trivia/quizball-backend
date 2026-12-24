-- Closest Wins takes the good, checked number questions of Kick Off by itself (harness.closest-wins.ts). Off: a person
-- turns it on in HQ. To take them out again: turn it off, then
--   UPDATE room_pool SET enabled = false, tags = ARRAY['kick-off', 'left'] WHERE game = 'aproximado' AND tags @> ARRAY['kick-off'];
INSERT INTO harness.policies (key, value, note) VALUES
  ('closest_wins.kick_off', 'false'::jsonb, 'Closest Wins: whether it takes the good, checked number questions of Kick Off by itself, and lets go of the ones that leave Kick Off.')
ON CONFLICT (key) DO NOTHING;
