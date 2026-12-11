-- migrate:no-transaction
-- Covering partial index for production Website & HQ Home visitor analytics:
-- answers 7d/30d/90d pageview aggregates and all-time unique visitors via a
-- zero-heap-fetch Index-Only Scan instead of random multi-GB heap reads.
CREATE INDEX CONCURRENTLY IF NOT EXISTS analytics_events_pageview_prod_cover_idx
  ON analytics.events (ts)
  INCLUDE (distinct_id, user_id, country, referring_domain, path)
  WHERE event = '$pageview' AND host IN ('quizball.io', 'www.quizball.io');
