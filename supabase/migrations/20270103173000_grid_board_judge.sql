INSERT INTO harness.policies (key, value, note) VALUES
  ('days.grid-daily.judge', 'false', 'The Day Judge reads whole Tic Tac Toe boards: coming daily days, and four online boards a night. It only looks and writes down what two readers of different makers call bad.'),
  ('days.grid-daily.judge.acts', 'false', 'Needs days.grid-daily.judge. An online board both readers call bad is switched off; HQ can switch it on again. Daily days are never changed.')
ON CONFLICT (key) DO NOTHING;
