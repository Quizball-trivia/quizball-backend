-- Rollback of 20261205170030_football_grid_series_rank_season.sql. Run after the application is rolled back (an older
-- build never reads the column) and after the rollbacks of 20261205170050 and 20261205170040. While a pinned series is still running, dropping
-- the pin would let it settle in whatever season is open at its end: this refuses then. Finished series keep their
-- rated admission (it carries the season), so their pins are only a copy.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'football_grid_series' AND column_name = 'rank_season_id') THEN
    RETURN;
  END IF;
  LOCK TABLE public.football_grid_series IN ACCESS EXCLUSIVE MODE NOWAIT;
  IF EXISTS (SELECT 1 FROM public.football_grid_series WHERE rank_season_id IS NOT NULL AND (status <> 'closed' OR EXISTS (
      SELECT 1 FROM public.football_grid_matches m JOIN public.football_grid_settlement_outbox x ON x.match_id = m.match_id
      WHERE m.series_id = football_grid_series.id AND x.status <> 'completed'))) THEN
    RAISE EXCEPTION 'ranked Tic Tac Toe series pinned to a rank season are still running or not settled yet; not dropped (stop ranked Tic Tac Toe admissions and let the settlement outbox drain on this build first)';
  END IF;
  ALTER TABLE public.football_grid_series DROP COLUMN rank_season_id;
END $$;
COMMIT;
