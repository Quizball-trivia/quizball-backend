-- Earned-item receipts keyed by member + item + source (Astra rarity review, blocker 2): one receipt per honour that
-- earned the item, so a repeat honour keeps its own receipt and a reversal can tell an earned copy from a bought one
-- (a refund never takes an item the member also earned). Ownership is still one inventory row. The table is new in
-- this release (20261202100000) and empty wherever it is deployed first.
-- Rollback: supabase/rollback/20261202140020_item_grant_receipts_by_source_rollback.sql
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.item_grant_receipts DROP CONSTRAINT IF EXISTS item_grant_receipts_pkey;
ALTER TABLE public.item_grant_receipts ADD CONSTRAINT item_grant_receipts_pkey PRIMARY KEY (user_id, product_id, source_ref);
