-- The Season Road credits a finish's whole Matchday (season-road.service.ts creditDayInTx, under the member's lock) and
-- back-credit lists a member's days: both read reward_finishes by member and Matchday day. CONCURRENTLY: the only
-- statement in this file (the runner allows it so).
-- Rollback: supabase/rollback/20261205120020_reward_finishes_user_day_idx_rollback.sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_reward_finishes_user_day ON public.reward_finishes (user_id, local_day);
