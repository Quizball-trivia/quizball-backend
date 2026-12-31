-- A fact whose quote does not prove it sends the Fact Checker on a second web search, a quarter of all it reads. Switched
-- on, it first looks at the pages it cited already, without the web (classic-steps.ts in the agents repository). The proof
-- asked for is the same. Off: a person turns it on.
INSERT INTO harness.policies (key, value, note) VALUES
  ('classic.rereads_cited.on', 'false'::jsonb, 'Question line: whether the Fact Checker looks again at the pages it cited before it searches the web a second time. Each fact needs the same proof as before; what is still open is searched as before. Saves GPT.')
ON CONFLICT (key) DO NOTHING;
