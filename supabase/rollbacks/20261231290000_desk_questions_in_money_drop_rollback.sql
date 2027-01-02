-- Undoes 20261231290000_desk_questions_in_money_drop.sql: Money Drop deals the world's questions alone again, also on a server
-- that still asks (it goes on without them). Who had which question stays written down (harness.local_desk_served): put in
-- again, the step gives nobody a question twice. Run it before the rollbacks of 20261231280100
-- and 20261231280000.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DROP FUNCTION harness.local_desk_draw(uuid), harness.local_desk_plays(uuid, uuid), harness.local_desk_approved(uuid), harness.local_desk_places(), harness.local_desk_country(text), harness.local_country_on(text);
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231290000';
  END IF;
END $$;
COMMIT;
