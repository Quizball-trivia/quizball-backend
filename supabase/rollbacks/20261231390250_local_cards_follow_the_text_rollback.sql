-- Undoes 20261231390250_local_cards_follow_the_text.sql, before the rollback of 20261231390200.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
DROP TRIGGER local_card_follows ON public.question_payloads;
DROP TRIGGER local_card_follows ON public.questions;
DROP FUNCTION harness.local_card_follows();
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231390250';
  END IF;
END $$;
COMMIT;
