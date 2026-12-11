-- Rollback of 20261205140000_season3_unlock_events.sql (run 20261205140010's rollback first). Run by hand after the
-- backend is rolled back (or with SEASON3_UNLOCKS_ENABLED off). Safe with rows in it, unseen ones included: the events
-- are announcements only; ownership lives in item_grant_receipts / user_inventory / badge_grants, which stay. Dropping
-- them only means pending unlock moments are not shown. Bounded locks: it gives up rather than queue behind traffic.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DROP TRIGGER IF EXISTS trg_unlock_events_on_account_deleted ON public.users;
DROP FUNCTION IF EXISTS public.unlock_events_on_account_deleted();
DROP TABLE IF EXISTS public.unlock_events;
COMMIT;
