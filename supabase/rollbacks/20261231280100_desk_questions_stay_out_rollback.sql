-- Undoes 20261231280100_desk_questions_stay_out.sql. Run it only together with the rollback of 20261231280000, right before it:
-- alone it leaves desk questions without their rule.
BEGIN;
-- public.questions is what the game reads: rather give up and be run again than let players queue behind this.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
DROP TRIGGER IF EXISTS local_desk_question_stays_out ON public.questions;
DROP FUNCTION IF EXISTS harness.local_desk_question_stays_out();
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231280100';
  END IF;
END $$;
COMMIT;
