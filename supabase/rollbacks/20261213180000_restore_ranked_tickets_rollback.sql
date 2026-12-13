-- Rollback of 20261213180000_restore_ranked_tickets: only for rolling the backend back to the ticket-free build.
-- Stops the refill again and forgets the migration. The one-off top-up (20261213180100) stays recorded, so it is not paid again.
BEGIN;
DO $$
BEGIN
  IF to_regclass('cron.job') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'refill-tickets-every-4h') THEN
      PERFORM cron.unschedule('refill-tickets-every-4h');
    END IF;
  END IF;
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261213180000';
  END IF;
END $$;
COMMIT;
