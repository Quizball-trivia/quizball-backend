-- migrate:no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS analytics_events_identify_user_idx ON analytics.events (user_id, ts DESC) WHERE event = '$identify';
