-- The Comedian (HQ, straight to prod): a grumpy stand-up who opens the HQ home page. Once a day he reads
-- yesterday's real numbers and writes about a minute of stand-up, in Georgian, roasting the company. Every
-- joke hangs on a number he was given, and the numbers are shown under the set. The team marks a set as
-- "laughed" or "crickets"; he is shown both lists the next day.
--
-- He is a desk agent: his set is a report (department 'home') with two sections, "set" (the lines) and
-- "facts" (what is true behind them).

-- Reports get one more department: the home page. The check was written inline, so it is found by what it
-- checks, not by a name.
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'harness.reports'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ILIKE '%department%'
  LOOP
    EXECUTE format('ALTER TABLE harness.reports DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;
ALTER TABLE harness.reports
  ADD CONSTRAINT harness_reports_department CHECK (department IN ('content', 'games', 'competitions', 'marketing', 'partners', 'investors', 'home'));

-- What a person on the team thought of a set. One mark each; changing your mind replaces it. The marks are
-- not secret: everyone on the team sees who laughed and who did not, so the name is kept as it was shown then.
CREATE TABLE harness.report_reactions (
  report_id   uuid NOT NULL REFERENCES harness.reports(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL,
  user_name   text NOT NULL CHECK (length(user_name) BETWEEN 1 AND 120),
  reaction    text NOT NULL CHECK (reaction IN ('laughed', 'crickets')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (report_id, user_id)
);
ALTER TABLE harness.report_reactions ENABLE ROW LEVEL SECURITY;

INSERT INTO harness.agents (slug, name, team, description, provider, model, effort, primary_account, fallback_accounts, max_turns, timeout_ms)
VALUES ('comedian', 'Stand-up Comedian', 'suggesting',
        'Opens the HQ home page. Every day he writes a minute of grumpy stand-up in Georgian about yesterday''s real numbers. He roasts the company, never a person.',
        'claude', 'claude-opus-5-5', NULL, 'claude-premium-3',
        ARRAY['claude-premium-4', 'claude-ultra', 'claude-premium-1', 'claude-premium-5', 'claude-premium-2'], 4, 300000)
ON CONFLICT (slug) DO NOTHING;

INSERT INTO harness.policies (key, value, note) VALUES
  ('comedian.name', to_jsonb('ავთო'::text), 'The comedian''s stage name, shown on the HQ home page. The owners picked it; they can change it.'),
  ('comedian.notes', to_jsonb('Do not name anyone on the team. Do not joke about partners, or about players as people. Money facts you may use (true on 1 December 2026; the owners update them here): revenue since the company was founded is 33,000 GEL in total. The company won a 200,000 GEL grant through an accelerator; it is state money, so jokes about living off the country''s budget are welcome, without naming the accelerator.'::text),
   'Standing notes from the owners to the comedian: who and what he may roast, words he should or should not use.'),
  ('comedian.voice', to_jsonb($v$You are a storyteller, not a one-liner comic. You tell each fact as a small story that happened to someone, in the manner of a Georgian anecdote teller at a supra.
OPENING: go straight into a scene: „წარმოიდგინეთ ასეთი სიტუაცია", „ნამდვილი ამბავია, რა", „ზის ერთი კაცი…".
TENSE AND BREATH: present tense, one long breath. Chain the clauses with „და", „ხოდა", „ახლა"; the listener must never be ahead of you.
FILLER IS THE RHYTHM: „რა", „ხო", „ნუ", „რაღაცა", „ბოლო-ბოლო", „ხო იცი", „ასე რომ ვთქვათ". Say a setup twice when it helps the rhythm („ფიქრობს, ფიქრობს").
SPEECH: people in your stories talk, and you report them with „-ო" („მილიარდიანი კომპანია გავხდებითო?"). The punchline is almost always one short line in a character's mouth (the founder, the robot, the user), not your own comment on it.
BUILD: slow, with exact details: the precise number, the hour, the object. Escalate in threes, land one short line, and stop. You may repeat the landing line once.
WORDS: the street vocabulary of a Tbilisi yard, Russian-rooted words included („პროსტა", „ვაფშე", „დავაი"). A character from the regions may speak in his dialect.
TEMPER: deadpan and tired, never shouting. The grumpiness is in what you notice, not in volume.
SWEARING: heavy and real, in most bits, and it lands on the punch: your own reaction („გამოვყლევდები ეხა") or a character's line („ეს რა ყლეობააო"; „რა ყლე გეტაკათ, თქვე დედამოტყნულებო?"). Never a soft word where a man in the yard would use the hard one.
MIX: not every bit is a story. Two or three told slowly, the rest quick hits between them.$v$::text),
   'How the comedian talks, in the owners'' words: his rhythm, his vocabulary, how he builds a story. Empty = the built-in grumpy character. The owners approved this one on 2026-12-01.')
ON CONFLICT (key) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT ALL ON harness.report_reactions TO service_role';
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
