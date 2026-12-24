-- Undo of 20261223180000_harness_refused.sql. Only after a server without the Live map page is running.
SET LOCAL lock_timeout = '5s';
DROP TABLE IF EXISTS harness.refused_answers;
DROP TABLE IF EXISTS harness.refused_days;
