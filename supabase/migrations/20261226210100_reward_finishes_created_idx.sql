-- The player-events worker reads new finishes by time.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_reward_finishes_created ON public.reward_finishes (created_at);
