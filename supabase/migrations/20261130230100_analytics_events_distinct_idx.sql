-- migrate:no-transaction
-- CMS person page: events of the browsers that signed in as an account ($identify links), newest first.
CREATE INDEX CONCURRENTLY IF NOT EXISTS analytics_events_distinct_ts_idx
  ON analytics.events (distinct_id, ts DESC);
