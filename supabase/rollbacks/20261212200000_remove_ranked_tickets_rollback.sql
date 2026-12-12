-- Rollback of 20261212200000_remove_ranked_tickets: only for rolling the backend back to a build that still
-- charges ranked tickets. Restores the 4-hourly refill and forgets the migration, so the next deploy that carries it
-- unschedules the job again.
BEGIN;
DO $$
BEGIN
  IF to_regclass('cron.job') IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'refill-tickets-every-4h') THEN
      -- UTC 00,04,08,12,16,20  ==  Georgia 04,08,12,16,20,00 (same schedule as 20260620000000).
      PERFORM cron.schedule('refill-tickets-every-4h', '0 0,4,8,12,16,20 * * *', 'SELECT public.refill_tickets_global()');
    END IF;
  END IF;
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261212200000';
  END IF;
END $$;
COMMIT;
