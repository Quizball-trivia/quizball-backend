-- First-party analytics events (replaces PostHog ingestion for the CMS Analytics section).
-- Written only by the backend: server events from trackEvent() and web events through the
-- POST /api/v1/e relay, in batched multi-row inserts. IP addresses are never stored.
-- Retention: rows are kept indefinitely for now; there is no cleanup job yet.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE SCHEMA IF NOT EXISTS analytics;

CREATE TABLE IF NOT EXISTS analytics.events (
  id               uuid NOT NULL,               -- posthog-js event uuid / server stable or random uuid
  ts               timestamptz NOT NULL,
  received_at      timestamptz NOT NULL DEFAULT now(),
  event            text NOT NULL,
  source           text NOT NULL CHECK (source IN ('web', 'server')),
  distinct_id      text NOT NULL,
  user_id          uuid,
  session_id       text,
  path             text,
  host             text,
  referring_domain text,
  country          char(2),
  browser          text,
  os               text,
  device_type      text,
  props            jsonb NOT NULL DEFAULT '{}',
  -- Per source: a browser must not be able to pre-empt a server event by reusing its id.
  PRIMARY KEY (id, source)
);

CREATE INDEX IF NOT EXISTS analytics_events_ts_idx ON analytics.events (ts);
CREATE INDEX IF NOT EXISTS analytics_events_event_ts_idx ON analytics.events (event, ts);

REVOKE ALL ON SCHEMA analytics FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL TABLES IN SCHEMA analytics FROM PUBLIC, anon, authenticated;
