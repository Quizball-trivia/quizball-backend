-- A translation the Locale Checker wrote again itself is read by an agent of the other AI maker before it goes live
-- (translation-read.ts in the agents repository). Off: a person turns it on. The question waits while that maker has no
-- free account.
INSERT INTO harness.policies (key, value, note) VALUES
  ('classic.second_reader.on', 'false'::jsonb, 'Question line: whether a translation the Locale Checker corrected itself is read by an agent of the other AI maker before it goes live. Refused twice, the question is set aside and another one is made.')
ON CONFLICT (key) DO NOTHING;
