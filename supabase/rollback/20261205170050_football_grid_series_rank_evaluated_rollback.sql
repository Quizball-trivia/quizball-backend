-- Rollback of 20261205170050_football_grid_series_rank_evaluated.sql AND 20261205170030_football_grid_series_rank_season.sql
-- together. Run after the application is rolled back. The two columns are one decision (was the series evaluated, and
-- for which season): dropping one without the other would let a running series be rated in whatever season is open
-- when it ends, so both go in one transaction under one lock, and nothing is dropped while any evaluated series
-- (pinned or unrated) is still running or has settlement work left. Stop ranked Tic Tac Toe admissions and let the
-- settlement outbox drain on the Season 3 build first.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
DO $$
DECLARE has_eval boolean; has_pin boolean;
BEGIN
  SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'football_grid_series' AND column_name = 'rank_evaluated_at'),
         EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'football_grid_series' AND column_name = 'rank_season_id')
    INTO has_eval, has_pin;
  IF NOT has_eval AND NOT has_pin THEN
    RETURN;
  END IF;
  LOCK TABLE public.football_grid_series IN ACCESS EXCLUSIVE MODE NOWAIT;
  IF has_pin THEN
  IF EXISTS (SELECT 1 FROM public.football_grid_series s WHERE s.rank_season_id IS NOT NULL AND (s.status <> 'closed' OR EXISTS (
      SELECT 1 FROM public.football_grid_matches m JOIN public.football_grid_settlement_outbox x ON x.match_id = m.match_id
      WHERE m.series_id = s.id AND x.status <> 'completed'))) THEN
    RAISE EXCEPTION 'ranked Tic Tac Toe series pinned to a rank season are still running or not settled yet; nothing dropped';
  END IF;
  END IF;
  IF has_eval THEN
  IF EXISTS (SELECT 1 FROM public.football_grid_series s WHERE s.rank_evaluated_at IS NOT NULL AND (s.status <> 'closed' OR EXISTS (
      SELECT 1 FROM public.football_grid_matches m JOIN public.football_grid_settlement_outbox x ON x.match_id = m.match_id
      WHERE m.series_id = s.id AND x.status <> 'completed'))) THEN
    RAISE EXCEPTION 'ranked-queue Tic Tac Toe series (pinned or unrated) are still running or not settled yet; nothing dropped';
  END IF;
  END IF;
  ALTER TABLE public.football_grid_series DROP COLUMN IF EXISTS rank_evaluated_at;
  ALTER TABLE public.football_grid_series DROP COLUMN IF EXISTS rank_season_id;
END $$;
COMMIT;
