-- How players answer each private room question: an estimate (share per option, or a typical miss for a number) and the
-- real answers of finished matches. Computer players answer from it. It points at the right answers: server only.
-- Rollback: supabase/rollback/20261220130100_room_item_crowd_rollback.sql
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE IF NOT EXISTS public.room_item_crowd (
  game text NOT NULL,
  item_id text NOT NULL,
  expected smallint[] CHECK (expected IS NULL OR array_length(expected, 1) = 4),
  guess_error real CHECK (guess_error > 0),
  guess_bias real,
  picks integer[] NOT NULL DEFAULT '{0,0,0,0}' CHECK (array_length(picks, 1) = 4),
  guesses integer NOT NULL DEFAULT 0,
  off_sum double precision NOT NULL DEFAULT 0,
  bias_sum double precision NOT NULL DEFAULT 0,
  sq_sum double precision NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (game, item_id)
);
ALTER TABLE public.room_item_crowd ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.room_item_crowd FROM PUBLIC, anon, authenticated;
