-- Rollback for 20261205130010_runtime_switches.sql. Run after the application is rolled back: a backend that still
-- reads the table treats a missing table (failed read) as crates off.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
DROP TABLE IF EXISTS public.runtime_switches;
COMMIT;
