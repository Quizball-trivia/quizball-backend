-- Name Chain and Football Draft come into HQ: their day is a draw from data the game already has (a footballer
-- release and a seed; a league in turn and a seed), so HQ adds the missing days itself (harness.days.drawn.ts).
-- A stored day is never changed. Football Draft's calendar ends in code, so nothing is added past that end.

INSERT INTO harness.policies (key, value, note) VALUES
  ('days.name-chain.ahead', '30'::jsonb, 'Name Chain: how many days after today should already be stored. HQ draws the missing ones itself.'),
  ('days.name-chain.store', 'true'::jsonb, 'Name Chain: whether HQ stores the days it draws. Off = no new days are added.'),
  ('days.draft.ahead', '60'::jsonb, 'Football Draft: how many days after today should already be stored, up to the end of its calendar. HQ draws the missing ones itself.'),
  ('days.draft.store', 'true'::jsonb, 'Football Draft: whether HQ stores the days it draws. Off = no new days are added.')
ON CONFLICT (key) DO NOTHING;
