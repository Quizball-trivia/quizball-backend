-- Rollback of 20261205170050_football_grid_series_rank_evaluated.sql. Run after the application is rolled back and
-- before 20261205170030's rollback. A running series evaluated as unrated would become "never evaluated" (and could
-- be rated in whatever season is open when it ends): this refuses while one is still running.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'football_grid_series' AND column_name = 'rank_evaluated_at') THEN
    RETURN;
  END IF;
  LOCK TABLE public.football_grid_series IN ACCESS EXCLUSIVE MODE NOWAIT;
  IF EXISTS (SELECT 1 FROM public.football_grid_series WHERE rank_evaluated_at IS NOT NULL AND rank_season_id IS NULL AND (status <> 'closed' OR EXISTS (
      SELECT 1 FROM public.football_grid_matches m JOIN public.football_grid_settlement_outbox x ON x.match_id = m.match_id
      WHERE m.series_id = football_grid_series.id AND x.status <> 'completed'))) THEN
    RAISE EXCEPTION 'unrated ranked-queue Tic Tac Toe series are still running or not settled yet; not dropped (let the settlement outbox drain on this build first)';
  END IF;
  ALTER TABLE public.football_grid_series DROP COLUMN rank_evaluated_at;
END $$;
COMMIT;
