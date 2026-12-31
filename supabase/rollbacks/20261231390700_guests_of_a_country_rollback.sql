-- Undoes 20261231390700_guests_of_a_country.sql, days after its switch: what guests have seen has to stay away from the members until
-- the last set they saw is three days old, and only the backend that knows these tables keeps it away. First 'local-content.guests' =
-- false, then wait, then the backend of before, then this file. Before its time it refuses.
BEGIN;
SET LOCAL lock_timeout = '2s';
DO $$
DECLARE
  v_last date := (SELECT max(day) FROM harness.guest_days WHERE made_at < day::timestamp AT TIME ZONE 'UTC' AND day <= (now() AT TIME ZONE 'UTC')::date);
BEGIN
  IF EXISTS (SELECT 1 FROM harness.policies WHERE key = 'local-content.guests' AND value = 'true'::jsonb) THEN RAISE EXCEPTION 'Guests are switched on. Set local-content.guests to false first'; END IF;
  IF v_last >= (now() AT TIME ZONE 'UTC')::date - 3 THEN RAISE EXCEPTION 'Guests may have seen the set of %. Not before %', v_last, v_last + 4; END IF;
END $$;
DROP FUNCTION harness.guest_days_now(), harness.guest_held(text), harness.guest_questions(text, text, uuid[]), harness.guest_plays(text, text, uuid, text);
DROP TABLE harness.guest_days, harness.guest_day_servers;
DELETE FROM harness.policies WHERE key = 'local-content.guests';
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231390700';
  END IF;
END $$;
COMMIT;
