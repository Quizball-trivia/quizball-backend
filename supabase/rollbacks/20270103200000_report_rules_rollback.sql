-- Undo of 20270103200000. Without the switch no rule runs. Items a rule closed stay as they are.
BEGIN;
SET LOCAL lock_timeout = '2s';
DELETE FROM harness.policies WHERE key = 'reports.rules.on';
DROP TABLE IF EXISTS harness.report_rule_counts;
COMMIT;
