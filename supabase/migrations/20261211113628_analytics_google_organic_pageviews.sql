-- migrate:no-transaction
-- The SEO charts start with Google organic pageviews. Evaluate the JSON predicate on
-- ingestion so a dashboard read can range-scan just those visits.
CREATE INDEX CONCURRENTLY IF NOT EXISTS analytics_events_google_organic_ts_idx
  ON analytics.events (ts)
  WHERE event = '$pageview' AND host = 'quizball.io' AND props->>'$search_engine' = 'google';
