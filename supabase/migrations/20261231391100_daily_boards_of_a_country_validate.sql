-- Reads the runs that were there before 20261231391000 against its rule. Players start and move meanwhile (SHARE UPDATE EXCLUSIVE).
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE public.grid_daily_runs VALIDATE CONSTRAINT chk_grid_daily_runs_market;
