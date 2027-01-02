BEGIN;
SET LOCAL lock_timeout = '3s';
DROP TABLE harness.weak_days;
DELETE FROM harness.policies WHERE key = 'days.weak.line';
COMMIT;
