-- A report whose answer the game never stored is a fault of the app: it closes as 'bug', counted per game and week in the
-- list of faults, never as 'fine' (the player was not wrong). Rollback: supabase/rollbacks/20270104120000_report_bug_state_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE harness.report_items DROP CONSTRAINT IF EXISTS report_items_state_check;
ALTER TABLE harness.report_items ADD CONSTRAINT report_items_state_check CHECK (state IN ('waiting', 'asked', 'out', 'fine', 'person', 'gone', 'bug')) NOT VALID;
ALTER TABLE harness.report_items VALIDATE CONSTRAINT report_items_state_check;
-- An answer the report rules hand to the readers is handed over once, even when two servers run the step at once.
CREATE UNIQUE INDEX IF NOT EXISTS uq_game_reports_attempt ON public.game_reports (source_ref) WHERE starts_with(source_ref, 'attempt:');
