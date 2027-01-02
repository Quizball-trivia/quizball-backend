-- Who took a question out by hand in HQ. Null: the checkers did, and their repairer may mend it and put it back.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';
ALTER TABLE harness.question_watch ADD COLUMN IF NOT EXISTS off_by text;
