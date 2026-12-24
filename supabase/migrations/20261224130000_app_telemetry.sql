-- What players do in the mobile app and what goes wrong there (POST /api/v1/app/telemetry). Kept apart from
-- analytics.events: steps are one row per batch, never one per tap, and what the CMS counts is counted at write time.
-- Written only by the backend. IP addresses are never stored.
-- Retention (app-telemetry sweeper): steps and counts 45 days, sessions and problems 180 days, and
-- a problem group as long as it has problems (or is ignored).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS analytics.app_sessions (
  id          uuid PRIMARY KEY,
  install     uuid NOT NULL,
  user_id     uuid,
  platform    text NOT NULL CHECK (platform IN ('ios', 'android')),
  os          text,
  model       text,
  memory_mb   integer,
  app_version text NOT NULL,
  build       text,
  update_id   text,
  locale      text,
  graphics    text,
  test        boolean NOT NULL DEFAULT false,
  country     char(2),
  started_at  timestamptz NOT NULL,
  last_at     timestamptz NOT NULL,
  last_seq    integer NOT NULL,              -- -1: only known from a problem reported by a later session
  screens     integer NOT NULL DEFAULT 0,
  taps        integer NOT NULL DEFAULT 0,
  dead_taps   integer NOT NULL DEFAULT 0,
  angry_taps  integer NOT NULL DEFAULT 0,
  events      integer NOT NULL DEFAULT 0,
  problems    integer NOT NULL DEFAULT 0,
  crashed     boolean NOT NULL DEFAULT false
) WITH (fillfactor = 85);

CREATE INDEX IF NOT EXISTS app_sessions_started_idx ON analytics.app_sessions (started_at);
CREATE INDEX IF NOT EXISTS app_sessions_install_idx ON analytics.app_sessions (install, started_at);
CREATE INDEX IF NOT EXISTS app_sessions_user_idx ON analytics.app_sessions (user_id, started_at) WHERE user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS analytics.app_steps (
  session_id  uuid NOT NULL,
  seq         integer NOT NULL,
  steps       jsonb NOT NULL,
  step_count  integer NOT NULL,
  last_screen text,                          -- the screen open at the end, where the next batch's taps begin
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, seq)
);

CREATE INDEX IF NOT EXISTS app_steps_received_idx ON analytics.app_steps (received_at);

CREATE TABLE IF NOT EXISTS analytics.app_problems (
  id          uuid PRIMARY KEY,
  fingerprint text NOT NULL,
  kind        text NOT NULL,
  fatal       boolean NOT NULL,
  name        text NOT NULL,
  message     text NOT NULL,
  stack       text NOT NULL,
  screen      text NOT NULL,
  trail       jsonb NOT NULL DEFAULT '[]',
  info        jsonb NOT NULL DEFAULT '{}',
  session_id  uuid,                          -- null: it ended an earlier run the app no longer knows
  install     uuid NOT NULL,
  user_id     uuid,
  platform    text NOT NULL,
  os          text,
  model       text,
  memory_mb   integer,
  graphics    text,
  app_version text NOT NULL,
  build       text,
  update_id   text,
  test        boolean NOT NULL DEFAULT false,
  happened_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS app_problems_group_idx ON analytics.app_problems (fingerprint, happened_at);
-- The crash alerts read a group's phones every few minutes: this keeps that off the wide rows.
CREATE INDEX IF NOT EXISTS app_problems_alert_idx ON analytics.app_problems (fingerprint, received_at) INCLUDE (install, platform) WHERE fatal AND NOT test;
CREATE INDEX IF NOT EXISTS app_problems_user_idx ON analytics.app_problems (user_id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS app_problems_happened_idx ON analytics.app_problems (happened_at);
CREATE INDEX IF NOT EXISTS app_problems_session_idx ON analytics.app_problems (session_id) WHERE session_id IS NOT NULL;

-- One row per problem group: what the team decided about it. fixed_in holds the versions it had been seen in when it
-- was marked fixed ({"versions": {"android": ["1.1.0", "42"]}, "updates": ["..."]}).
CREATE TABLE IF NOT EXISTS analytics.app_problem_groups (
  fingerprint text PRIMARY KEY,
  first_seen  timestamptz NOT NULL,
  state       text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'fixed', 'ignored', 'came_back')),
  state_at    timestamptz NOT NULL DEFAULT now(),
  state_by    uuid,
  fixed_in    jsonb
);

-- Steps per hour ('h', kept 3 days; not the taps, which have a row per button) and per Georgia day ('d'), so no page ever reads the jsonb of many sessions.
CREATE TABLE IF NOT EXISTS analytics.app_counts (
  bucket      text NOT NULL CHECK (bucket IN ('h', 'd')),
  kind        text NOT NULL,
  at          timestamptz NOT NULL,
  platform    text NOT NULL,
  app_version text NOT NULL,
  test        boolean NOT NULL,
  screen      text NOT NULL,
  name        text NOT NULL DEFAULT '',
  n           integer NOT NULL,
  PRIMARY KEY (bucket, kind, at, platform, app_version, test, screen, name)
) WITH (fillfactor = 85);

REVOKE ALL ON analytics.app_sessions, analytics.app_steps, analytics.app_problems, analytics.app_problem_groups, analytics.app_counts
  FROM PUBLIC, anon, authenticated;
