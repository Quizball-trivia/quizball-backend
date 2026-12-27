BEGIN;
LOCK TABLE public.questions, public.question_payloads, public.room_pool IN ACCESS EXCLUSIVE MODE;
DROP TRIGGER IF EXISTS question_payloads_options_read_apart ON public.question_payloads;
DROP TRIGGER IF EXISTS questions_options_read_apart ON public.questions;
DROP TRIGGER IF EXISTS room_pool_options_read_apart_insert ON public.room_pool;
DROP TRIGGER IF EXISTS room_pool_options_read_apart_update ON public.room_pool;
DROP FUNCTION IF EXISTS public.options_read_apart();
DROP FUNCTION IF EXISTS public.option_clashes(jsonb);
DROP FUNCTION IF EXISTS public.option_reads_as(text, text);
DO $$
BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261230150000';
  END IF;
END $$;
COMMIT;
