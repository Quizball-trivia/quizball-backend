-- Rollback for 20261205120020_reward_finishes_user_day_idx.sql (safe at any time; the Road's day credit reads slower
-- without it). The only statement in this file.
DROP INDEX CONCURRENTLY IF EXISTS public.idx_reward_finishes_user_day;
