-- migrate:no-transaction
-- CMS Analytics guest tiles read one event over a time window.
CREATE INDEX CONCURRENTLY IF NOT EXISTS guest_journey_events_event_occurred_idx
  ON public.guest_journey_events (event, occurred_at);
