-- The words a person passed after a false stop of the letter check. Every server reads them again within five minutes.
INSERT INTO harness.policies (key, value, note) VALUES
  ('words.allowed', '[]'::jsonb, 'Words the letter check calls broken although they are right, for example a foreign name inside a sentence: ["word", "another"]. They pass in every language.')
ON CONFLICT (key) DO NOTHING;
