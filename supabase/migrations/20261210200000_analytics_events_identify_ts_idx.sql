-- migrate:no-transaction
-- Covers the identifyLinks CTE across analytics-board tiles (events-misc, extra-db, seo)
-- so 30d/90d $identify lookups do an index-only range scan instead of scanning all-time anon ids.
CREATE INDEX CONCURRENTLY IF NOT EXISTS analytics_events_identify_ts_idx
  ON analytics.events (ts, (props->>'$anon_distinct_id'), user_id)
  INCLUDE (distinct_id)
  WHERE event = '$identify' AND (props->>'$anon_distinct_id') IS NOT NULL;
