-- How often a stored "no" was not said to a player, because the text is only a word of a club's name and the player was
-- asked for the full name instead (sky-shot.which-club.ts). The verdict itself stays as it is.
-- Locks: public.sky_shot_judgements ACCESS EXCLUSIVE, for the moment it takes to write the column down: no row is read or rewritten.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE public.sky_shot_judgements ADD COLUMN IF NOT EXISTS overtaken integer NOT NULL DEFAULT 0;
