-- Undoes 20261230160000_harness_report_waiting_since.sql. First the server goes back: the newer one reads this column.
SET LOCAL lock_timeout = '3s';
ALTER TABLE harness.report_items DROP COLUMN IF EXISTS waiting_since;
