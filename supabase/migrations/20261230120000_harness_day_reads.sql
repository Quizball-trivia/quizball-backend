-- What was found of the stored days of Horserace, Codenames and Football Draft before their players get them
-- (harness.days.readers.ts): code checks all three, the Day Judge reads the Codenames boards, and an AI of another maker reads
-- those he did not like.
SET LOCAL lock_timeout = '3s';

CREATE TABLE harness.day_reads (
  game            text NOT NULL,
  day             date NOT NULL,
  -- the version of the day that was looked at
  content_version bigint NOT NULL,
  -- old: stored before this began. second: waits for the second reader. again: bad, to be made again. unread: a part could
  -- not be read. late: its players got it, or somebody has played it, without a finished check.
  state           text NOT NULL CHECK (state IN ('old', 'reading', 'second', 'good', 'again', 'unread', 'person', 'late')),
  parts           jsonb NOT NULL DEFAULT '[]',
  note            text NOT NULL DEFAULT '',
  -- the version a day had before the checks began: while it has it, the day is only touched with days.readers.stored
  stored_as       bigint,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (game, day)
);
ALTER TABLE harness.day_reads ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.day_reads FROM PUBLIC;

-- What the running worker can do, written by it every few minutes: HQ hands out no job that an older one would fail.
CREATE TABLE harness.worker_skills (
  skill   text PRIMARY KEY CHECK (length(skill) <= 80),
  seen_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE harness.worker_skills ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.worker_skills FROM PUBLIC;

-- No stand-in: one of the Day Judge's own make proves nothing.
INSERT INTO harness.agents (slug, name, team, description, provider, model, effort, primary_account, fallback_accounts, max_turns, timeout_ms)
SELECT 'day-judge-second', 'Second Day Reader', 'checking',
       'Reads the Codenames boards the Day Judge did not like, without knowing that he did not. A board is changed only when both find it bad.',
       'codex', 'gpt-6.3-astra', 'low', primary_account, fallback_accounts, 4, 540000
  FROM harness.agents WHERE slug = 'answer-checker-codex'
ON CONFLICT (slug) DO UPDATE SET status = 'active';   -- paused by this migration's rollback
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM harness.agents WHERE slug = 'day-judge-second') THEN RAISE EXCEPTION 'answer-checker-codex is not here, so the second reader has no accounts to start from'; END IF;
END $$;

INSERT INTO harness.day_reads (game, day, content_version, state, stored_as)
SELECT 'football-race', day, content_version, 'old', content_version FROM public.football_race_days WHERE day >= current_date
UNION ALL SELECT 'codenames', day, content_version, 'old', content_version FROM public.codenames_word_days WHERE day >= current_date
UNION ALL SELECT 'draft', day, content_version, 'old', content_version FROM public.draft_days WHERE day >= current_date;

INSERT INTO harness.policies (key, value, note) VALUES
  ('days.football-race.judge', 'true'::jsonb, 'Horserace: code checks every new day before players get it. Off: new days go out unchecked.'),
  ('days.codenames.judge', 'true'::jsonb, 'Codenames: the Day Judge reads the boards of every new day in all languages, and an AI of another maker those he did not like. Off: new days go out unread.'),
  ('days.draft.judge', 'true'::jsonb, 'Football Draft: code plays every new day through before players get it. Off: new days go out unchecked.'),
  ('days.readers.stored', 'false'::jsonb, 'Horserace, Codenames and Football Draft: also check, and with the switch for changing days change, the days that were stored before the checks began, nearest first.'),
  ('days.readers.replace', 'false'::jsonb, 'Horserace, Codenames and Football Draft: change a stored day that is bad. Codenames only when both readers call a board bad and the new one was read and is good. Never today, tomorrow, or a day somebody has played. Off: bad days are only shown.'),
  ('days.readers.tries', '2'::jsonb, 'Codenames: how many new boards may be made for one that both readers call bad. After that a person is asked, unless all they found is a word of the other side that tempts.'),
  ('days.readers.per_day', '12'::jsonb, 'Codenames: how many calls to an AI the two readers may make in a day, four languages each time.')
ON CONFLICT (key) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON harness.day_reads, harness.worker_skills TO service_role;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
