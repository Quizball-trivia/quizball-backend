-- Undo of 20261224200000_app_telemetry, 20261224200010_feedback_platform, 20261224200020_app_telemetry_account_deleted
-- and 20261224200030_app_telemetry_account_deleted_lock.
-- Only after a server without App health is running: this one writes the platform with every feedback message.
SET LOCAL lock_timeout = '5s';
DROP TRIGGER IF EXISTS trg_app_telemetry_on_account_deleted ON public.users;
DROP FUNCTION IF EXISTS public.app_telemetry_on_account_deleted();
ALTER TABLE harness.feedback DROP COLUMN IF EXISTS platform;
ALTER TABLE public.season3_survey_responses DROP COLUMN IF EXISTS platform;
ALTER TABLE public.game_feedback DROP COLUMN IF EXISTS platform;
DROP TABLE IF EXISTS analytics.app_counts, analytics.app_problem_groups, analytics.app_problems, analytics.app_steps, analytics.app_sessions;
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version IN ('20261224200000', '20261224200010', '20261224200020', '20261224200030');
  END IF;
END $$;
