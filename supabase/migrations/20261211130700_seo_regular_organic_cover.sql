-- migrate:no-transaction
-- The organic daily chart and the first step of two funnels need only these
-- columns. Classify organic pageviews when indexing instead of fetching each
-- full event and its JSON on dashboard opens.
CREATE INDEX CONCURRENTLY IF NOT EXISTS analytics_events_regular_organic_cover_idx
  ON analytics.events (ts) INCLUDE (distinct_id, user_id)
  WHERE event = '$pageview' AND host = 'quizball.io'
    AND props->>'$search_engine' = 'google'
    AND analytics.seo_traffic_category_v1((props->>'$raw_user_agent') COLLATE "C") = 'regular';
