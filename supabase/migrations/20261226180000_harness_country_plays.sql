-- HQ → Content → Countries: what the people of each country play, one Georgia day at a time (harness.country-count.ts).
SET LOCAL lock_timeout = '3s';

CREATE TABLE harness.country_plays (
  day       date NOT NULL,
  market    text NOT NULL,              -- markets.code, or 'other'
  game      text NOT NULL,              -- the game's key in HQ; 'quiz' for the categories of the three old quiz games
  key       text NOT NULL DEFAULT '',   -- '' the whole game, else a category id or the name of a pack
  people    integer NOT NULL DEFAULT 0 CHECK (people >= 0),
  plays     integer NOT NULL DEFAULT 0 CHECK (plays >= 0),
  offered   integer NOT NULL DEFAULT 0 CHECK (offered >= 0),
  picked    integer NOT NULL DEFAULT 0 CHECK (picked >= 0),
  banned    integer NOT NULL DEFAULT 0 CHECK (banned >= 0),
  answered  integer NOT NULL DEFAULT 0 CHECK (answered >= 0),
  correct   integer NOT NULL DEFAULT 0 CHECK (correct >= 0),
  PRIMARY KEY (day, market, game, key)
);
COMMENT ON TABLE harness.country_plays IS 'Plays per Georgia day, country and game (key ''''), and per category or pack inside it. Filled by the server.';

CREATE TABLE harness.country_plays_days (
  day         date PRIMARY KEY,
  claimed_at  timestamptz,              -- a server is counting it; one that stopped halfway is taken over
  tries       smallint NOT NULL DEFAULT 0, -- since the last good night's rest: after two a day is left alone until the next day
  counted_at  timestamptz
);

-- People cannot be added up over days: the same person comes back. One line per person and game says when they last played.
CREATE TABLE harness.country_people (
  who       bigint NOT NULL,            -- a hash of the person, never the person
  game      text NOT NULL,              -- '' any game, 'quiz' any of the three old quiz games
  market    text NOT NULL,
  last_day  date NOT NULL,
  PRIMARY KEY (who, game)
);
COMMENT ON TABLE harness.country_people IS 'The last day each person played each game, and from which country, for the days the page looks at. Older lines are removed.';

ALTER TABLE harness.country_plays ENABLE ROW LEVEL SECURITY;
ALTER TABLE harness.country_plays_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE harness.country_people ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.country_plays, harness.country_plays_days, harness.country_people FROM PUBLIC;
