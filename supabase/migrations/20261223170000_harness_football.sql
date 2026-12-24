-- What our football database holds, for HQ → Content → Live map → Football database. The database itself lives on
-- another machine that the game server cannot reach; every night it sends this copy: one row per club with its
-- footballers inside, and the faults its own audit found. Nothing in the game reads these tables.
CREATE TABLE harness.football_clubs (
  id          text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 40),
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  country     text,
  players     integer NOT NULL DEFAULT 0 CHECK (players >= 0),
  -- Numbers and issues for the list: years, sources, games, issues [{code, n}].
  facts       jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(facts) = 'object'),
  -- [name, nationality, position, from, to, games, sources, used in, flags] per footballer. Read one club at a time.
  squad       jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(squad) = 'array'),
  -- What was sent, so an unchanged club is not written again.
  hash        text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE harness.football_clubs ENABLE ROW LEVEL SECURITY;

-- Every footballer of every club by name, to find one: `place` is his line in the club's squad.
CREATE TABLE harness.football_names (
  club_id     text NOT NULL REFERENCES harness.football_clubs (id) ON DELETE CASCADE,
  place       integer NOT NULL CHECK (place >= 0),
  person      text NOT NULL,
  -- Without accents, capitals and signs.
  name        text NOT NULL,
  PRIMARY KEY (club_id, place)
);
CREATE INDEX football_names_person_idx ON harness.football_names (person);
ALTER TABLE harness.football_names ENABLE ROW LEVEL SECURITY;

CREATE TABLE harness.football_faults (
  id          text PRIMARY KEY CHECK (id ~ '^[a-z0-9_]{2,60}$'),
  title       text NOT NULL,
  priority    integer NOT NULL CHECK (priority BETWEEN 1 AND 3),
  count       integer NOT NULL CHECK (count >= 0),
  -- The count at the check before, to see it fall.
  count_before integer,
  cause       text NOT NULL DEFAULT '',
  hurts       text NOT NULL DEFAULT '',
  fix         text NOT NULL DEFAULT '',
  examples    jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(examples) = 'array'),
  -- open · fixing: a fix is built, not switched on · fixed · accepted: known and left as it is
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'fixing', 'fixed', 'accepted')),
  checked_at  timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE harness.football_faults ENABLE ROW LEVEL SECURITY;

-- The count of a fault each night, for its line in HQ. Kept 90 days.
CREATE TABLE harness.football_fault_days (
  fault       text NOT NULL,
  day         date NOT NULL,
  count       integer NOT NULL CHECK (count >= 0),
  PRIMARY KEY (fault, day)
);
ALTER TABLE harness.football_fault_days ENABLE ROW LEVEL SECURITY;

-- Every time a new copy of the database was tested before the games may use it, and what the watchman found not
-- running. Tests and watch: [{id, title, ok, detail}]. Kept 90 days.
CREATE TABLE harness.football_checks (
  at          timestamptz PRIMARY KEY,
  passed      boolean NOT NULL,
  tests       jsonb NOT NULL CHECK (jsonb_typeof(tests) = 'array'),
  watch       jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(watch) = 'array'),
  -- The faults counted in the new copy: {fault: count}.
  counts      jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(counts) = 'object')
);
ALTER TABLE harness.football_checks ENABLE ROW LEVEL SECURITY;

-- What the nightly gap fixer did: one row a night, kept 90 days.
CREATE TABLE harness.football_fixes (
  day          date PRIMARY KEY,
  at           timestamptz NOT NULL,
  spent_cents  int NOT NULL CHECK (spent_cents >= 0),
  limit_cents  int NOT NULL CHECK (limit_cents >= 0),
  -- [{fault, tried, fixed, held}]
  by_fault     jsonb NOT NULL CHECK (jsonb_typeof(by_fault) = 'array'),
  -- [{id, fault, say, result, why}]
  samples      jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(samples) = 'array')
);
ALTER TABLE harness.football_fixes ENABLE ROW LEVEL SECURITY;

-- One row: when the copy was taken, and the totals of the whole database.
CREATE TABLE harness.football_copy (
  id          boolean PRIMARY KEY DEFAULT true CHECK (id),
  taken_at    timestamptz NOT NULL,
  totals      jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(totals) = 'object')
);
ALTER TABLE harness.football_copy ENABLE ROW LEVEL SECURITY;

-- How each game judges answers, and what the last check of real answers found (HQ → Content → Live map → Answer
-- checks). One row per game, one per fault that games share. The examples are real answers: they stay in this table.
CREATE TABLE harness.answer_checks (
  id          text PRIMARY KEY CHECK (id ~ '^[a-z0-9-]{2,60}$'),
  kind        text NOT NULL CHECK (kind IN ('game', 'cause')),
  position    integer NOT NULL DEFAULT 0,
  data        jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),
  checked_at  timestamptz NOT NULL
);
ALTER TABLE harness.answer_checks ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT ALL ON harness.football_clubs, harness.football_names, harness.football_faults, harness.football_fault_days, harness.football_checks, harness.football_fixes, harness.football_copy, harness.answer_checks TO service_role';
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
