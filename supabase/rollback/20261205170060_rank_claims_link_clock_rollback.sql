-- Rollback of 20261205170060_rank_claims_link_clock.sql. Run after the application is rolled back. Dropping the stamps
-- makes a season close fall back to guest_journeys.linked_at (a link's transaction start): a sign-up that waited across
-- a season's end would then count as made before it. The stamps matter only between a season's end and its close
-- snapshot. An application rollback does NOT need this (an older build never reads the column): keep it. Refuses
-- while a close run is unfinished or while any closed season has no close snapshot yet (it still needs the stamps).
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'rank_claims' AND column_name = 'link_clock_at') THEN
    RETURN;
  END IF;
  LOCK TABLE public.rank_claims IN ACCESS EXCLUSIVE MODE NOWAIT;
  IF to_regclass('public.season_close_runs') IS NOT NULL AND EXISTS (SELECT 1 FROM public.season_close_runs WHERE completed_at IS NULL) THEN
    RAISE EXCEPTION 'a season close is still in progress; not dropped (finish it first)';
  END IF;
  IF to_regclass('public.season_close_runs') IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.seasons s WHERE s.status = 'closed' AND s.ends_at >= (SELECT min(c.link_clock_at) - interval '1 day' FROM public.rank_claims c)
        AND NOT EXISTS (SELECT 1 FROM public.season_close_runs r WHERE r.season_id = s.id AND r.completed_at IS NOT NULL)) THEN
    RAISE EXCEPTION 'a closed season has not been snapshotted by the season close yet and still needs the link stamps; not dropped';
  END IF;
  ALTER TABLE public.rank_claims DROP COLUMN link_clock_at;
END $$;
COMMIT;
