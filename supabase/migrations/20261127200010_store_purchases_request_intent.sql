-- Purchase intents for Quiz Match items (see 20261127200000_zone_match_items.sql): a retried purchase with the same
-- request id returns the first receipt and never charges twice. Unique index: 20261127200200.
-- Rollback: supabase/rollback/20261127200000_zone_match_items_rollback.sql
ALTER TABLE public.store_purchases
  ADD COLUMN IF NOT EXISTS request_id uuid,
  ADD COLUMN IF NOT EXISTS request_slug text;
