-- Undoes 20261231390700_guests_of_a_country.sql. First 'local-content.guests' = false. The backend that knows this table keeps what guests
-- have seen away from the members until the last set is OLDER than three days (four days past its date, UTC): wait for that, or accept that
-- a member may meet such a question.
-- THEN THE BACKEND OF BEFORE, AND THIS FILE ONLY WHEN THE LAST SERVER OF THE NEW ONE IS GONE: it reads this table in the statement that
-- reads the switches, and without the table it reads neither.
BEGIN;
SET LOCAL lock_timeout = '2s';
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM harness.policies WHERE key = 'local-content.guests' AND value = 'true'::jsonb) THEN RAISE EXCEPTION 'Guests are switched on. Set local-content.guests to false first'; END IF;
END $$;
DROP FUNCTION harness.guest_days_now(), harness.guest_held(text), harness.guest_questions(text, text, uuid[]), harness.guest_plays(text, text, uuid, text);
DROP TABLE harness.guest_days;
DELETE FROM harness.policies WHERE key = 'local-content.guests';
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231390700';
  END IF;
END $$;
COMMIT;
