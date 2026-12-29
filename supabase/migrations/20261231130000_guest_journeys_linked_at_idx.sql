-- migrate:no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_guest_journeys_linked_at_guest
  ON public.guest_journeys (linked_at DESC)
  WHERE guest_user_id IS NOT NULL AND linked_user_id IS NOT NULL;
