-- Moments in a member's life worth a message or a chart (a streak about to end, a first game, a friend request).
-- Written only by the player-events worker, from rows the games, streaks, friends, ranks and store already committed.
-- Kept apart from analytics.events: several of these happen to a player who is away, and the visit charts count
-- every row there as a visit. Members only; no names, emails or other players' ids.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS analytics.player_events (
  id          uuid PRIMARY KEY,               -- derived from what happened, so a second pass never repeats it
  -- No foreign key: it would lock the player's users row on every insert, and all of users while it is created.
  -- Account deletion removes the rows (…210300).
  user_id     uuid NOT NULL,
  event       text NOT NULL CHECK (event ~ '^[a-z][a-z0-9_]{0,63}$'),
  occurred_at timestamptz NOT NULL,
  props       jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(props) = 'object'),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS player_events_created_idx ON analytics.player_events (created_at);
CREATE INDEX IF NOT EXISTS player_events_event_idx ON analytics.player_events (event, occurred_at);
CREATE INDEX IF NOT EXISTS player_events_user_idx ON analytics.player_events (user_id, occurred_at DESC);

-- How far each source has been read.
CREATE TABLE IF NOT EXISTS analytics.player_event_cursors (
  source       text PRIMARY KEY,
  started_at   timestamptz NOT NULL,          -- what happened before is not reported
  read_through timestamptz NOT NULL,
  ran_at       timestamptz NOT NULL
);

REVOKE ALL ON analytics.player_events, analytics.player_event_cursors FROM PUBLIC, anon, authenticated;
