-- The player-events worker reads new streak days by time.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_streak_days_created ON public.streak_days (created_at);
