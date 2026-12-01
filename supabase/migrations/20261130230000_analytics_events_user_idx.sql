-- migrate:no-transaction
-- CMS person page: one account's tracked events, newest first.
CREATE INDEX CONCURRENTLY IF NOT EXISTS analytics_events_user_ts_idx
  ON analytics.events (user_id, ts DESC) WHERE user_id IS NOT NULL;
