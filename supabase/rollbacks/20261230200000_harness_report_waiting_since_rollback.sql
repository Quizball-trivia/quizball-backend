-- Undoes 20261230200000_harness_report_waiting_since.sql.
-- Run ONLY AFTER reverting server code (newer server code reads waiting_since; leaving the nullable column in place is the safest rollback).
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE harness.report_items DROP COLUMN IF EXISTS waiting_since;
COMMIT;
