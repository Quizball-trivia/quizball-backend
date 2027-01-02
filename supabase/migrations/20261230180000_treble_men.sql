-- Football Treble takes a new list of footballers by itself once the Quality Reader has read it
-- (harness.treble-men.ts). Off: a new list waits in HQ until a person puts it in the game.
INSERT INTO harness.policies (key, value, note) VALUES
  ('treble.men', 'false'::jsonb, 'Football Treble: whether a new list of footballers goes into the game by itself once the Quality Reader has read it and found nothing wrong.')
ON CONFLICT (key) DO NOTHING;
