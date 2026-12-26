-- migrate:no-transaction
-- HQ → Marketing → Shorts counts who came through our own social links. Without this it reads every pageview of 30 days.
CREATE INDEX CONCURRENTLY IF NOT EXISTS analytics_events_shorts_visits_idx
  ON analytics.events (ts)
  WHERE event = '$pageview' AND props->>'utm_medium' = 'shorts';
