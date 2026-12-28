-- Undoes 20261228150000_refusal_days.sql (and its validation). Roll the server back first. The totals of content_gaps stay.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';
DROP TABLE IF EXISTS public.content_gap_days;
ALTER TABLE harness.refused_days DROP CONSTRAINT IF EXISTS refused_days_readers, DROP COLUMN IF EXISTS read_once, DROP COLUMN IF EXISTS read_twice;
ALTER TABLE harness.refused_checks DROP COLUMN IF EXISTS sample, DROP COLUMN IF EXISTS not_collected;
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version IN ('20261228150000', '20261228150100');
  END IF;
END $$;
COMMIT;
