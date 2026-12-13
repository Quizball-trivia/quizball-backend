-- Tickets are back (owner 2026-12-13): restart the 4-hourly refill that 20261212200000 unscheduled.
-- Any job left under the name is replaced, so a stale schedule or command cannot pass for the real one.
DO $$
BEGIN
  IF to_regclass('cron.job') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'refill-tickets-every-4h') THEN
      PERFORM cron.unschedule('refill-tickets-every-4h');
    END IF;
    -- UTC 00,04,08,12,16,20  ==  Georgia 04,08,12,16,20,00 (same schedule as 20260620000000).
    PERFORM cron.schedule('refill-tickets-every-4h', '0 0,4,8,12,16,20 * * *', 'SELECT public.refill_tickets_global()');
  END IF;
END;
$$;
