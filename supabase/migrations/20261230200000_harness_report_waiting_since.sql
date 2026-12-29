-- What players report: since when an item waits. A new complaint about it, or handing it to the checkers, does not start its time again; opening it again does.
-- Nullable metadata-only DDL (no table rewrite, no full-table UPDATE under ACCESS EXCLUSIVE): existing rows fall back to first_at via coalesce(waiting_since, first_at).
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';

ALTER TABLE harness.report_items ADD COLUMN IF NOT EXISTS waiting_since timestamptz;
COMMENT ON COLUMN harness.report_items.waiting_since IS 'Read for the first time, or opened again (NULL falls back to first_at). After two days without an answer of the checkers it goes to a person';
