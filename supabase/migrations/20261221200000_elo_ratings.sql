-- Season 3 ranks become Elo: one number per player and game (`rp` = `mmr`), and a rated table may have more than two
-- seats (Auction). Schema only; the rows written on the old scale are converted by 20261221200050_elo_ratings_backfill.
-- Rollback: supabase/rollback/20261221200000_elo_ratings_rollback.sql
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';

-- Staging ran this file before as 20261220140000. Each change is made only where it is missing, so the second run takes
-- no table lock there while matches settle.
DO $$
BEGIN
  -- Small table: validated in place.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.rated_admissions'::regclass AND conname = 'chk_rated_admissions_source'
      AND pg_get_constraintdef(oid) LIKE '%''auction''%'
  ) THEN
    ALTER TABLE public.rated_admissions DROP CONSTRAINT IF EXISTS chk_rated_admissions_source;
    ALTER TABLE public.rated_admissions ADD CONSTRAINT chk_rated_admissions_source CHECK (source IN ('room', 'grid', 'zone', 'auction'));
  END IF;

  -- Finishing place at a table of more than two seats (null at two: `result` says it).
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.rating_changes'::regclass AND attname = 'place' AND NOT attisdropped) THEN
    ALTER TABLE public.rating_changes ADD COLUMN place smallint;
  END IF;

  -- What a ranked Tic Tac Toe series is worth to its players, fixed when it starts (football-grid.rank.ts): the rated
  -- seats as they will be admitted. Null: not a rated series, or one started before this column.
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.football_grid_series'::regclass AND attname = 'rank_seats' AND NOT attisdropped) THEN
    ALTER TABLE public.football_grid_series ADD COLUMN rank_seats jsonb;
  END IF;
END $$;

-- A hidden head start in a season's first matches, for players who ended the season before near the top of a game
-- (scripts/rank-head-starts.ts fills it once, before the season opens). No row: the ordinary start, 1000.
CREATE TABLE IF NOT EXISTS public.rank_head_starts (
  season_number integer NOT NULL,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  game_key text NOT NULL,
  elo integer NOT NULL CHECK (elo BETWEEN 1000 AND 1200),
  PRIMARY KEY (user_id, game_key, season_number)
);
DO $$
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.rank_head_starts'::regclass) THEN
    ALTER TABLE public.rank_head_starts ENABLE ROW LEVEL SECURITY;
  END IF;
END $$;
REVOKE ALL ON public.rank_head_starts FROM PUBLIC, anon, authenticated;
