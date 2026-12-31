-- Reads the runs that were there before 20261231391600 against its rule. Players start and move meanwhile (SHARE UPDATE EXCLUSIVE).
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE public.tenable_runs VALIDATE CONSTRAINT chk_tenable_runs_market;
