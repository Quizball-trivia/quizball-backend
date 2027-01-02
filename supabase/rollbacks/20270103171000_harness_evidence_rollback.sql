-- Undo of 20270103171000. The servers go back first. One that still runs only logs that nothing could be written down. The history is lost.
BEGIN;
SET LOCAL lock_timeout = '2s';
DROP TABLE IF EXISTS harness.alarm_days, harness.proof_days;
COMMIT;
