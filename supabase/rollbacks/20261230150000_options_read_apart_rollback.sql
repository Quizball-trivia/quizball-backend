-- First the check says yes to everything: that needs no lock, and it stays so if the tables are too busy for the rest
-- (then run this file again).
BEGIN;
CREATE OR REPLACE FUNCTION public.options_read_apart() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$ BEGIN RETURN NEW; END $$;
COMMIT;
BEGIN;
-- All three tables or none, as in the migration.
DO $$ BEGIN
  FOR i IN 1..200 LOOP
    BEGIN
      LOCK TABLE public.questions, public.question_payloads, public.room_pool IN ACCESS EXCLUSIVE MODE NOWAIT;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN PERFORM pg_sleep(0.05);
    END;
  END LOOP;
  RAISE EXCEPTION 'Somebody is still saving questions: nothing was changed, run this again' USING ERRCODE = 'lock_not_available';
END $$;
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
