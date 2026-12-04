-- Validates chk_store_crate_opens_to_debt, added NOT VALID by 20261205130000 (a scan under SHARE UPDATE EXCLUSIVE:
-- reads and writes go on; every existing row is 0 from the default).
-- Rollback: supabase/rollback/20261205130020_season3_crate_receipt_snapshot_validate_rollback.sql
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
ALTER TABLE public.store_crate_opens VALIDATE CONSTRAINT chk_store_crate_opens_to_debt;
