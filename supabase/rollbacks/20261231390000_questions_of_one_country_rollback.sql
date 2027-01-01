-- Undoes 20261231390000 and 20261231390100, after the rollback of 20261231390200. A server from before cannot read a question
-- that is 'local', so each becomes what it knows and gives to nobody: archived, and of the kind no ordinary game reads.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
-- In two steps: a change of its status is refused for one of the desk's shelf (they are archived already, 20261231390300).
UPDATE public.questions SET status = 'archived' WHERE visibility = 'local' AND status <> 'archived';
UPDATE public.questions SET visibility = 'wl_private' WHERE visibility = 'local';
ALTER TABLE public.questions
  DROP CONSTRAINT questions_local_never_ranked,
  DROP CONSTRAINT questions_visibility_check,
  ADD CONSTRAINT questions_visibility_check CHECK (visibility IN ('public', 'wl_private')) NOT VALID;
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version IN ('20261231390000', '20261231390100');
  END IF;
END $$;
COMMIT;
-- Reads the whole bank, and players go on meanwhile (SHARE UPDATE EXCLUSIVE). Not done in time: run these four lines again.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';
ALTER TABLE public.questions VALIDATE CONSTRAINT questions_visibility_check;
COMMIT;
