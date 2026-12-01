-- migrate:no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS analytics_events_identify_anon_idx ON analytics.events ((props->>'$anon_distinct_id')) WHERE event = '$identify';
