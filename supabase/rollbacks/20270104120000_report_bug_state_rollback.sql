-- Rollback of 20270104120000_report_bug_state.sql: a report closed as a fault of the app waits for a person again.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DROP INDEX IF EXISTS public.uq_game_reports_attempt;
UPDATE harness.report_items SET state = 'person', decided_by = NULL WHERE state = 'bug';
ALTER TABLE harness.report_items DROP CONSTRAINT IF EXISTS report_items_state_check;
ALTER TABLE harness.report_items ADD CONSTRAINT report_items_state_check CHECK (state IN ('waiting', 'asked', 'out', 'fine', 'person', 'gone'));
