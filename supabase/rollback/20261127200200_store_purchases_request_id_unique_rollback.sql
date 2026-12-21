-- Rollback for 20261127200200_store_purchases_request_id_unique.sql. Roll the backend back first (purchases of Quiz
-- Match items rely on the index as the replay backstop).
DROP INDEX CONCURRENTLY IF EXISTS public.uq_store_purchases_user_request;
