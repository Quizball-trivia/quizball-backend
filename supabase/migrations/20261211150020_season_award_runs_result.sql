-- Season awards: the frozen manifest column for databases that created season_award_runs before it was added to
-- 20261211150000 (local and rehearsal databases). A run frozen without its manifest cannot be trusted: this refuses
-- rather than invent one (re-freeze it). New databases already have the column; this changes nothing there.
-- Rollback: supabase/rollback/20261211150020_season_award_runs_result_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.season_award_runs ADD COLUMN IF NOT EXISTS result jsonb;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.season_award_runs WHERE result IS NULL) THEN
    RAISE EXCEPTION 'season_award_runs has a run frozen without its manifest; re-freeze it before migrating';
  END IF;
END $$;
ALTER TABLE public.season_award_runs ALTER COLUMN result SET NOT NULL;
