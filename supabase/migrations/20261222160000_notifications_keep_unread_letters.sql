-- Notifications retention: a letter stays until its player has closed it.
--
-- A letter is an announcement one player gets as a pop-up on the web
-- (data.display = 'letter'). The 3-day window deletes it whether or not its
-- player has opened the site in that time (it deleted one on 2026-12-22). From
-- now on the daily job leaves a letter alone while it is unread, and for 3 days
-- after it was read (the bell row can reopen it during that time). Every other
-- row keeps the 3-day window from 20260613160000.
--
-- The letter test is `data @> ...`, not `data->>'display' = 'letter'`: that
-- comparison is NULL for a row without the key, and NOT NULL would keep every
-- ordinary announcement for ever.

CREATE EXTENSION IF NOT EXISTS pg_cron;

-- Replace the job rather than add a second one.
DO $$
DECLARE
  existing_job_id bigint;
BEGIN
  SELECT jobid INTO existing_job_id
  FROM cron.job
  WHERE jobname = 'cleanup-old-notifications';

  IF existing_job_id IS NOT NULL THEN
    PERFORM cron.unschedule(existing_job_id);
  END IF;
END $$;

-- Daily at 03:30 UTC, as before.
SELECT cron.schedule(
  'cleanup-old-notifications',
  '30 3 * * *',
  $$
    DELETE FROM public.notifications
    WHERE created_at < NOW() - INTERVAL '3 days'
      AND NOT (
        type = 'announcement'
        AND data @> '{"display":"letter"}'::jsonb
        AND (read_at IS NULL OR read_at >= NOW() - INTERVAL '3 days')
      )
  $$
);
