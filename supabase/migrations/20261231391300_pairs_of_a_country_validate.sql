-- Reads the runs that were there before 20261231391200 against its rule. Players start and move meanwhile (SHARE UPDATE EXCLUSIVE).
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE public.shared_player_runs VALIDATE CONSTRAINT chk_shared_player_runs_market;
