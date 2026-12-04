-- Validates the widened store_products.type CHECK added NOT VALID by 20261205160000 (a scan of a small table under
-- SHARE UPDATE EXCLUSIVE: reads and writes go on).
-- Rollback: supabase/rollback/20261205160020_season3_coin_bundle_type_validate_rollback.sql
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
ALTER TABLE public.store_products VALIDATE CONSTRAINT store_products_type_check;
