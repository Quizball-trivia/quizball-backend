-- migrate:no-transaction
-- Superseded by uq_users_lower_nickname_reserved (20261206120200), which covers the same rows plus staged bots.
DROP INDEX CONCURRENTLY IF EXISTS public.uq_users_lower_nickname_claimable;
