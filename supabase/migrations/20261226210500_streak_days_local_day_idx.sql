-- The player-events worker reads who played in the last days.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_streak_days_local_day ON public.streak_days (local_day, user_id);
