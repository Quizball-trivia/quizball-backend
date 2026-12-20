-- Rollback of 20261220201500_remove_ranked_tickets: only for rolling the backend back to the ticket build.
-- Restarts the refill with the schedule and command it had, switches back on exactly the packs that migration
-- switched off, and forgets the migration. The audit table stays, so running the migration again is harmless.
BEGIN;
DO $$
BEGIN
  IF to_regclass('cron.job') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'refill-tickets-every-4h') THEN
      PERFORM cron.unschedule('refill-tickets-every-4h');
    END IF;
    -- UTC 00,04,08,12,16,20  ==  Georgia 04,08,12,16,20,00 (same as 20261213180000).
    PERFORM cron.schedule('refill-tickets-every-4h', '0 0,4,8,12,16,20 * * *', 'SELECT public.refill_tickets_global()');
  END IF;
  IF to_regclass('public.ticket_removal_2026_12_20_products') IS NOT NULL THEN
    UPDATE public.store_products p SET is_active = true
    FROM public.ticket_removal_2026_12_20_products r
    WHERE p.id = r.product_id AND NOT p.is_active;
  END IF;
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261220201500';
  END IF;
END $$;
COMMIT;
