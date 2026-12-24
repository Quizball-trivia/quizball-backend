-- How often players of the room games get something they already had. Every day HQ looks at a sample of the last
-- day's players of each game (harness.seen-before.ts) and writes one line per game and language here. HQ shows it on
-- the game's page: the games and languages with the most repeats need new content first.
SET LOCAL lock_timeout = '3s';

CREATE TABLE harness.seen_before (
  day     date NOT NULL,
  -- As in room_matches.game.
  game    text NOT NULL CHECK (char_length(game) BETWEEN 1 AND 40),
  -- The player's interface language. Empty only on the line of a game with nothing to count.
  lang    text NOT NULL CHECK (char_length(lang) <= 8),
  -- The people looked at, what their last match put to them, and how much of it was in their forty matches before.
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
