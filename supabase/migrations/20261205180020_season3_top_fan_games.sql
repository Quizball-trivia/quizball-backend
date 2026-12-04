-- Season 3 Top Fan activations (BACKEND-WAVE3-REVIEW-sol-6.2 P1): the day each canonical game's Top Fan counting
-- starts, recorded by hand (scripts/top-fan-month.ts --activate). A month counts for a game when eligible_from is on
-- or before its 1st; a game with no row is reported as not activated and never frozen. The writer refuses to move a
-- date once a month of that game was frozen. New, empty table. Private: RLS on, no client grants.
-- Rollback: supabase/rollback/20261205180020_season3_top_fan_games_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.top_fan_games (
  game_key text PRIMARY KEY,
  eligible_from date NOT NULL,
  note text,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_top_fan_games_key CHECK (game_key ~ '^[a-z0-9_]{1,64}$')
);
ALTER TABLE public.top_fan_games ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.top_fan_games FROM PUBLIC, anon, authenticated;
