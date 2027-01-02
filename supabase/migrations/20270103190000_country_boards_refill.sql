-- HQ sees when a country's own Tic Tac Toe boards run out and orders new ones by itself (harness.country-boards.ts). A maker without
-- AI, on the football database's server, makes them out of clues the answers in use already know and publishes them as one set
-- (scripts/football-grid-country-boards.ts). Off until somebody switches it on.
SET LOCAL lock_timeout = '3s';

CREATE TABLE harness.country_board_orders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  market          text NOT NULL CHECK (market ~ '^[a-z]{2,8}$'),
  theme           text NOT NULL CHECK (theme ~ '^[a-z]{2,40}$'),
  -- How long the country's boards lasted when this was ordered.
  days_left       integer NOT NULL CHECK (days_left >= 0),
  -- open: nobody has made them yet. made: a set is published. nothing: too few good ones can be made. expired: nobody came for it.
  state           text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'made', 'nothing', 'expired')),
  reason          text NOT NULL DEFAULT '' CHECK (length(reason) <= 400),
  boards          integer CHECK (boards > 0),
  release_version integer,
  created_at      timestamptz NOT NULL DEFAULT now(),
  closed_at       timestamptz,
  CHECK ((state = 'open') = (closed_at IS NULL)),
  CHECK ((state = 'made') = (boards IS NOT NULL AND release_version IS NOT NULL)),
  CHECK (state NOT IN ('nothing', 'expired') OR length(btrim(reason)) > 0)
);
CREATE UNIQUE INDEX country_board_orders_one_open ON harness.country_board_orders (market) WHERE state = 'open';
CREATE INDEX country_board_orders_recent ON harness.country_board_orders (market, created_at DESC);

-- How long each country's own boards last, counted once a day.
CREATE TABLE harness.country_board_days (
  market     text PRIMARY KEY CHECK (market ~ '^[a-z]{2,8}$'),
  -- So many days from tomorrow on at least every second one has a board of the country.
  days_left  integer NOT NULL CHECK (days_left >= 0),
  -- Of the next 30 days, so many have one or would get one.
  own_days   integer NOT NULL CHECK (own_days BETWEEN 0 AND 30),
  counted_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE harness.country_board_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE harness.country_board_days ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.country_board_orders, harness.country_board_days FROM PUBLIC, anon, authenticated;

INSERT INTO harness.policies (key, value, note) VALUES
  ('local-content.boards.on', 'false', 'HQ orders new Tic Tac Toe boards of a country by itself when they last less than local-content.floor days.'),
  ('local-content.boards.never', '["teammate:a9dc8fb6-3e2c-4bc9-98cc-49d4231ff392", "teammate:05e1b3df-4194-4aef-a256-eec199cef42b", "teammate:710290b5-7649-4e45-b333-ef87e2afad8b"]', 'Tic Tac Toe clues no new board may use, by their key. These three mean another footballer than the one players think of.')
ON CONFLICT (key) DO NOTHING;
