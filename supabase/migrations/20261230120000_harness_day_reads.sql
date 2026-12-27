-- What was found of the stored days of Horserace, Codenames and Football Draft before their players get them
-- (harness.days.readers.ts): code checks all three, and the Day Judge reads the Codenames boards.
SET LOCAL lock_timeout = '3s';

CREATE TABLE harness.day_reads (
  game            text NOT NULL,
  day             date NOT NULL,
  -- the version of the day that was looked at
  content_version bigint NOT NULL,
  -- old: stored before this began. again: bad, and made again in the next round. late: its players got it unchecked.
  state           text NOT NULL CHECK (state IN ('old', 'reading', 'good', 'again', 'person', 'late')),
  parts           jsonb NOT NULL DEFAULT '[]',
  note            text NOT NULL DEFAULT '',
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (game, day)
);
ALTER TABLE harness.day_reads ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.day_reads FROM PUBLIC;

INSERT INTO harness.day_reads (game, day, content_version, state)
SELECT 'football-race', day, content_version, 'old' FROM public.football_race_days WHERE day >= current_date
UNION ALL SELECT 'codenames', day, content_version, 'old' FROM public.codenames_word_days WHERE day >= current_date
UNION ALL SELECT 'draft', day, content_version, 'old' FROM public.draft_days WHERE day >= current_date;

INSERT INTO harness.policies (key, value, note) VALUES
  ('days.football-race.judge', 'true'::jsonb, 'Horserace: code checks every new day before players get it and deals a bad one again. Off: new days go out unchecked.'),
  ('days.codenames.judge', 'true'::jsonb, 'Codenames: the Day Judge reads the boards of every new day in all languages, and the words that spoil a board are changed. Off: new days go out unread.'),
  ('days.draft.judge', 'true'::jsonb, 'Football Draft: code plays every new day through before players get it and draws a bad one again. Off: new days go out unchecked.'),
  ('days.readers.stored', 'false'::jsonb, 'Horserace, Codenames and Football Draft: also check the days that were stored before the checks began, nearest first, and make the bad ones again.'),
  ('days.readers.tries', '2'::jsonb, 'Codenames: how often a day may be changed because the Day Judge did not like it. After that a person is asked, unless all that is left is a word of the other side that tempts.'),
  ('days.readers.per_day', '12'::jsonb, 'Codenames: how many times a day the Day Judge may be asked, four languages each time.')
ON CONFLICT (key) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON harness.day_reads TO service_role;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
