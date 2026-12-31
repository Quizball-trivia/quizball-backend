-- Undoes 20261231390700_guests_of_a_country.sql. A server that still asks closes the games for guests and goes on.
BEGIN;
SET LOCAL lock_timeout = '2s';
DROP FUNCTION harness.guest_days_now(), harness.guest_questions(text, text, uuid[]), harness.guest_plays(text, text, uuid, text);
DROP TABLE harness.guest_days;
DELETE FROM harness.policies WHERE key = 'local-content.guests';
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231390700';
  END IF;
END $$;
COMMIT;
