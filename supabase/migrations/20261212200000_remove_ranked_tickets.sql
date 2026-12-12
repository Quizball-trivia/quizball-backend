-- Tickets are gone (owner 2026-12-12): ranked is free and the store no longer lists ticket packs.
-- Stopping the refill freezes balances for the one-off refund of unused packs. Everything an older
-- backend still needs (refill_tickets_global(), the ticket_pack rows, users.tickets) stays, so a
-- rolled-back deploy keeps working; a later migration drops them with the last code that writes them.
DO $$
BEGIN
  IF to_regclass('cron.job') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'refill-tickets-every-4h') THEN
      PERFORM cron.unschedule('refill-tickets-every-4h');
    END IF;
  END IF;
END;
$$;
