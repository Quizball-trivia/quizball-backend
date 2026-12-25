-- The player-events worker reads new rank changes of placed members by time.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_rating_changes_member_created ON public.rating_changes (created_at) WHERE subject_kind = 'user' AND placement_game_no IS NULL;
