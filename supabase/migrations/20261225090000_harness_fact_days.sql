-- Daily games whose days a person loaded from files come into HQ: HQ makes the missing days itself from the checked
-- Tic Tac Toe answers (harness.days.facts.ts). A stored day is never changed. Every switch starts off: the owner turns
-- a game on once its first days have been looked at.

INSERT INTO harness.policies (key, value, note) VALUES
  ('days.shared-player.ahead', '30'::jsonb, 'Played for Both: how many days after today should already be stored. HQ picks the missing pairs itself.'),
  ('days.shared-player.store', 'false'::jsonb, 'Played for Both: whether HQ stores the days it makes. Off = no new days are added.'),
  ('days.dato-falso.ahead', '30'::jsonb, 'Odd One Out: how many days after today should already be stored. HQ makes the missing cards itself.'),
  ('days.dato-falso.store', 'false'::jsonb, 'Odd One Out: whether HQ stores the days it makes. Off = no new days are added.'),
  ('days.conexiones.ahead', '30'::jsonb, 'Connections: how many days after today should already be stored. HQ makes the missing boards itself.'),
  ('days.conexiones.store', 'false'::jsonb, 'Connections: whether HQ stores the days it makes. Off = no new days are added.'),
  ('days.buscaminas.ahead', '30'::jsonb, 'Minesweeper: how many days after today should already be stored. HQ makes the missing days itself.'),
  ('days.buscaminas.store', 'false'::jsonb, 'Minesweeper: whether HQ stores the days it makes. Off = no new days are added.')
ON CONFLICT (key) DO NOTHING;
