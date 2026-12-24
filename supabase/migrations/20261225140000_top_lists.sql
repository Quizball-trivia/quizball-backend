-- Football Top 10 comes into HQ. A script works out lists of ten from our match records and an AI editor reads them;
-- they wait here until HQ gives one to a day (harness.days.top10.ts). A stored day is never changed. The switch starts
-- off: the owner turns it on once the first days have been looked at.
SET LOCAL lock_timeout = '3s';

CREATE TABLE harness.top_lists (
  topic_key  text PRIMARY KEY CHECK (char_length(topic_key) BETWEEN 1 AND 80),
  -- How the list is counted (a season's scorers, a final table): lists of one family are kept apart in the calendar.
  family     text NOT NULL CHECK (char_length(family) BETWEEN 1 AND 40),
  -- The league, club and country it is about.
  about      text[] NOT NULL DEFAULT '{}',
  -- A list of the game without what is only known on its day: {kind, tier, title, note, asOf, slots}, in every language.
  list       jsonb NOT NULL CHECK (jsonb_typeof(list) = 'object'),
  -- What an AI editor said of it before it came here, in a few words, and how many of the ten a fan finds.
  said       text NOT NULL DEFAULT '',
  finds      smallint CHECK (finds BETWEEN 0 AND 10),
  -- Taken out: it is never given to a day.
  off_at     timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE harness.top_lists ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON harness.top_lists TO service_role;
  END IF;
END $$;

INSERT INTO harness.policies (key, value, note) VALUES
  ('days.tenable.ahead', '30'::jsonb, 'Top 10: how many days after today should already be stored. HQ picks the missing lists itself.'),
  ('days.tenable.store', 'false'::jsonb, 'Top 10: whether HQ stores the days it makes. Off = no new days are added.'),
  ('days.tenable.judge', 'true'::jsonb, 'Top 10: whether an AI editor reads every new day before it is stored.')
ON CONFLICT (key) DO NOTHING;
