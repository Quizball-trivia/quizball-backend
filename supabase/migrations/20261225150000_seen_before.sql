-- How often players of the room games get something they already had. Every night HQ looks at a sample of the last
-- day's matches of each game (harness.seen-before.ts) and writes one line per game and language here. HQ shows it on
-- the game's page: the games and languages with the most repeats need new content first.
SET LOCAL lock_timeout = '3s';

CREATE TABLE harness.seen_before (
  day     date NOT NULL,
  -- As in room_matches.game.
  game    text NOT NULL CHECK (char_length(game) BETWEEN 1 AND 40),
  -- The player's interface language, or empty when the game was not told.
  lang    text NOT NULL CHECK (char_length(lang) <= 8),
  -- The players looked at, what they were dealt, and how much of it they had had in their last forty matches of the game.
  players integer NOT NULL CHECK (players >= 0),
  shown   integer NOT NULL CHECK (shown >= 0),
  again   integer NOT NULL CHECK (again BETWEEN 0 AND shown),
  PRIMARY KEY (day, game, lang)
);
ALTER TABLE harness.seen_before ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON harness.seen_before TO service_role;
  END IF;
END $$;
