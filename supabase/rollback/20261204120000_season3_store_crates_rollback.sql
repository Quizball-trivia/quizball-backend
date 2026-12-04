-- Rollback for 20261204120000_season3_store_crates.sql (drops crate receipts; wallet and inventory rows stay).
DROP TABLE IF EXISTS public.store_crate_opens;
