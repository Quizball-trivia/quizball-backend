-- Undoes 20261228120000_game_reports.sql. Switch "Report Reader" off in HQ and roll the server back first. It deletes what
-- players reported: to keep it, copy public.game_reports and harness.report_items first. The reports in the older tables
-- are not touched. Bad marks the reader made stay: they are the rows of harness.content_marks with member_id 'report-reader'.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DROP TABLE IF EXISTS harness.report_items, public.game_reports;
DELETE FROM harness.makers WHERE id = 'report-reader';
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261228120000';
  END IF;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
