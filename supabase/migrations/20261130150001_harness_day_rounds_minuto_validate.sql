-- Validates the Day Builder game check 20261130150000 added NOT VALID. VALIDATE takes a lock that lets reads and writes
-- of the rounds go on while it scans, so Football Clues and Último keep running.
ALTER TABLE harness.day_rounds VALIDATE CONSTRAINT harness_day_rounds_game;
