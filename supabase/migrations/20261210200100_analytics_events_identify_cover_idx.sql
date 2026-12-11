-- migrate:no-transaction
-- Covering partial index for identifyLinks: Index-Only Scan over (ts, anon_distinct_id, user_id).
CREATE INDEX CONCURRENTLY IF NOT EXISTS analytics_events_identify_cover_idx
  ON analytics.events (ts, anon_distinct_id, user_id)
  WHERE event = '$identify' AND anon_distinct_id IS NOT NULL;
