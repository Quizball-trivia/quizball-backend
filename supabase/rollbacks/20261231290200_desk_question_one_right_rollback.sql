-- Undoes 20261231290200_desk_question_one_right.sql. No question changes. Run it before the rollback of 20261231290100.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE IF EXISTS harness.local_desk_questions DROP CONSTRAINT IF EXISTS local_desk_questions_one_right;
DROP FUNCTION IF EXISTS harness.local_desk_one_right(jsonb);
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231290200';
  END IF;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
