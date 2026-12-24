-- Daily games whose days a person loaded from files come into HQ: HQ makes the missing days itself from the checked
-- Tic Tac Toe answers (harness.days.facts.ts). A stored day is never changed. Every switch starts off: the owner turns
-- a game on once its first days have been looked at.

INSERT INTO harness.policies (key, value, note) VALUES
  ('days.shared-player.ahead', '30'::jsonb, 'Played for Both: how many days after today should already be stored. HQ picks the missing pairs itself.'),
  ('days.shared-player.store', 'false'::jsonb, 'Played for Both: whether HQ stores the days it makes. Off = no new days are added.')
ON CONFLICT (key) DO NOTHING;
