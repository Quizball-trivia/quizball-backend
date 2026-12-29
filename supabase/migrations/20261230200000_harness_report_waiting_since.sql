-- What players report: since when an item waits. A new complaint about it, or handing it to the checkers, does not start its time again; opening it again does.
SET LOCAL lock_timeout = '3s';

ALTER TABLE harness.report_items ADD COLUMN IF NOT EXISTS waiting_since timestamptz NOT NULL DEFAULT now();
COMMENT ON COLUMN harness.report_items.waiting_since IS 'Read for the first time, or opened again. After two days without an answer of the checkers it goes to a person';
-- (A handful of rows: the reports began on 27 December.)
UPDATE harness.report_items SET waiting_since = first_at;
