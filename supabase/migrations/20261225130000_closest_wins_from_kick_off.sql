-- Closest Wins takes the good, checked number questions of Kick Off by itself (harness.closest-wins.ts). Off: a person
-- turns it on in HQ, on the page of Closest Wins. Turned off again, they leave the game within half an hour.
-- An older server cannot start a match with one of their new kinds (year, points, count): turn it on only when every
-- old server has stopped, and before an older version goes back up take them out (see the rollback file).
INSERT INTO harness.policies (key, value, note) VALUES
  ('closest_wins.kick_off', 'false'::jsonb, 'Closest Wins: whether it takes the good, checked number questions of Kick Off by itself, and lets go of the ones that leave Kick Off.')
ON CONFLICT (key) DO NOTHING;
