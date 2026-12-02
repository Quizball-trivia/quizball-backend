-- Rollback for 20261202100000_item_earn_tables.sql. Receipts record which honour granted an item: drop them only on a
-- rehearsal, or after copying them out (the granted user_inventory rows stay either way).
DROP TABLE IF EXISTS public.item_ownership_stats;
DROP TABLE IF EXISTS public.item_grant_receipts;
