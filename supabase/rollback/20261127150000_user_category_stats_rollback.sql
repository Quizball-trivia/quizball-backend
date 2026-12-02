-- Rollback for 20261127150000_user_category_stats.sql. Roll the backend back first (it writes these tables when a
-- match completes; a missing table only logs a warning and skips the stats). Drops the per-category counts.
DROP TABLE IF EXISTS public.user_category_stat_receipts;
DROP TABLE IF EXISTS public.user_category_stats;
