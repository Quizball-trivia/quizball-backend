-- Iconic serials ("No. 7 · S3", changelog 4b27) read an item's receipts by product; the primary key starts with the
-- member. Partial (live receipts only). CONCURRENTLY: the only statement in this file (the runner allows it so).
-- Rollback: supabase/rollback/20261202170020_item_grant_receipts_product_idx_rollback.sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_item_grant_receipts_product_live ON public.item_grant_receipts (product_id, user_id) WHERE revoked_at IS NULL;
