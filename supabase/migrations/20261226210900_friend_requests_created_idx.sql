-- The player-events worker reads new friend requests by time.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_friend_requests_created ON public.friend_requests (created_at);
