-- Reads the runs that were there before 20270102100800 against its rule. Players start and move meanwhile (SHARE UPDATE EXCLUSIVE).
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE public.football_race_runs VALIDATE CONSTRAINT chk_football_race_runs_market;
