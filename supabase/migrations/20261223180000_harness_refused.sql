-- Typed answers our games refused, read again every day by the answer check (HQ → Content → Live map → Refused answers).
-- The check runs on the football database's computer and sends one report a day. Nothing in the game reads these tables.
--   refused_days     per day and game: how many answers were refused, read again, and right after all
--   refused_answers  the single answers worth a look: right, unsure, and the wrong ones typed most. These are real
--                    questions and answers: they stay in this table.
CREATE TABLE harness.refused_days (
  -- The morning the check ran (Georgian time); it reads the 24 hours before.
  day          date NOT NULL,
  game         text NOT NULL CHECK (game ~ '^[a-z0-9-]{2,60}$'),
  refused      integer NOT NULL CHECK (refused >= 0),
  -- judged = right + wrong + unsure. The rest waits for the next day.
  judged       integer NOT NULL CHECK (judged BETWEEN 0 AND refused),
  was_right    integer NOT NULL CHECK (was_right >= 0),
  unsure       integer NOT NULL CHECK (unsure >= 0),
  spent_cents  numeric(8, 2) NOT NULL DEFAULT 0 CHECK (spent_cents >= 0),
  PRIMARY KEY (day, game),
  CHECK (was_right + unsure <= judged)
);
ALTER TABLE harness.refused_days ENABLE ROW LEVEL SECURITY;

CREATE TABLE harness.refused_answers (
  -- Made by the check from game + question + answer: the same answer refused again is the same row.
  id           text PRIMARY KEY CHECK (id ~ '^[a-f0-9]{16,40}$'),
  -- The last day it was refused.
  day          date NOT NULL,
  game         text NOT NULL CHECK (game ~ '^[a-z0-9-]{2,60}$'),
  question     text NOT NULL CHECK (length(question) BETWEEN 1 AND 300),
  answer       text NOT NULL CHECK (length(answer) BETWEEN 1 AND 120),
  -- How many times it was typed, all days together.
  players      integer NOT NULL CHECK (players >= 1),
  verdict      text NOT NULL CHECK (verdict IN ('right', 'wrong', 'unsure')),
  reason       text NOT NULL DEFAULT '' CHECK (length(reason) <= 500),
  cause        text NOT NULL DEFAULT '' CHECK (length(cause) <= 120),
  action       text NOT NULL DEFAULT '' CHECK (length(action) <= 300),
  -- found · ready: proven, waits to be loaded · added: the game accepts it now · held: waits for proof or a person · rejected
  state        text NOT NULL CHECK (state IN ('found', 'ready', 'added', 'held', 'rejected')),
  state_at     timestamptz NOT NULL DEFAULT now(),
  -- The person who held or approved it: the check does not change that again. Null: the check decided.
  state_by     text CHECK (length(state_by) <= 120)
);
CREATE INDEX refused_answers_newest ON harness.refused_answers (day DESC, players DESC, id);
CREATE INDEX refused_answers_by_game ON harness.refused_answers (game, day DESC, players DESC, id);
ALTER TABLE harness.refused_answers ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT ALL ON harness.refused_days, harness.refused_answers TO service_role';
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
