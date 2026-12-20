-- Season 3 ranks become Elo: one number per player and game (`rp` = `mmr`), and a rated table may have more than two
-- seats (Auction). Brings the ratings and receipts written on the old scale (RP = 600 + 2 x (mmr - 1000)) to it; they
-- exist only where Season 3 was opened before this (staging), elsewhere the tables are empty.
-- Rollback: supabase/rollback/20261220130000_elo_ratings_rollback.sql
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';

-- Small tables: validated in place.
ALTER TABLE public.rated_admissions DROP CONSTRAINT IF EXISTS chk_rated_admissions_source;
ALTER TABLE public.rated_admissions ADD CONSTRAINT chk_rated_admissions_source CHECK (source IN ('room', 'grid', 'zone', 'auction'));

-- Finishing place at a table of more than two seats (null at two: `result` says it).
ALTER TABLE public.rating_changes ADD COLUMN IF NOT EXISTS place smallint;

-- What a ranked Tic Tac Toe series is worth to its players, fixed when it starts (football-grid.rank.ts): the rated
-- seats as they will be admitted. Null: not a rated series, or one started before this column.
ALTER TABLE public.football_grid_series ADD COLUMN IF NOT EXISTS rank_seats jsonb;

-- A hidden head start in a season's first matches, for players who ended the season before near the top of a game
-- (scripts/rank-head-starts.ts fills it once, before the season opens). No row: the ordinary start, 1000.
CREATE TABLE IF NOT EXISTS public.rank_head_starts (
  season_number integer NOT NULL,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  game_key text NOT NULL,
  elo integer NOT NULL CHECK (elo BETWEEN 1000 AND 1200),
  PRIMARY KEY (user_id, game_key, season_number)
);
ALTER TABLE public.rank_head_starts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rank_head_starts FROM PUBLIC, anon, authenticated;

-- (Only rows still on the old scale, so running it again changes nothing.)
UPDATE public.game_ratings SET
  mmr = round(mmr),
  rp = round(mmr)::int,
  peak_rp = CASE WHEN peak_rp > 0 THEN GREATEST(round(mmr)::int, round(1000 + (peak_rp - 600) / 2.0)::int) ELSE 0 END
WHERE rp IS DISTINCT FROM round(mmr)::int;

UPDATE public.rating_changes SET
  old_rp = round(old_mmr)::int, new_rp = round(new_mmr)::int, delta_rp = round(new_mmr)::int - round(old_mmr)::int, formula_version = 2
WHERE formula_version = 1;
