-- The celebration a player has equipped for each moment of the ranked games (a sale won, a square taken, a match won...).
-- No row: everything they own for it takes turns. The names are the code's (modules/moments).
SET LOCAL lock_timeout = '3s';

CREATE TABLE IF NOT EXISTS public.user_moment_celebrations (
  user_id    uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  moment     text NOT NULL CHECK (char_length(moment) BETWEEN 1 AND 32),
  item_id    text NOT NULL CHECK (char_length(item_id) BETWEEN 1 AND 64),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, moment)
);
ALTER TABLE public.user_moment_celebrations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.user_moment_celebrations FROM PUBLIC, anon, authenticated;
