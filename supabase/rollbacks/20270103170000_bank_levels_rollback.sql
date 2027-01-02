-- Undo of 20270103170000. It gives no level back: for that, first SELECT * FROM harness.undo_daily_levels('stat_sniper') and ('missing_xi'),
-- again until skipped is 0. Without the switches the servers change no level.
BEGIN;
SET LOCAL lock_timeout = '2s';
DELETE FROM harness.policies WHERE key IN ('labels.stat_sniper', 'labels.missing_xi', 'labels.stat_sniper.day', 'labels.missing_xi.day');
DROP FUNCTION IF EXISTS harness.undo_daily_levels(text);
COMMIT;
