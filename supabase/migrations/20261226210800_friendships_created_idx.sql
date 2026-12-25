-- The player-events worker reads new friendships by time.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_friendships_created ON public.friendships (created_at);
