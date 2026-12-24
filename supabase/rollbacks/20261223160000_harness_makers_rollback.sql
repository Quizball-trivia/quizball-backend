-- Undo of 20261223160000_harness_makers.sql. Only after a server without the Live map page is running.
SET LOCAL lock_timeout = '5s';
DROP TABLE IF EXISTS harness.maker_runs;
DROP TABLE IF EXISTS harness.makers;
