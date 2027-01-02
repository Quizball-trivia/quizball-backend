-- Undo of 20270103173000. Without the switches nothing is read. Boards it switched off stay off: HQ switches them on again one by one
-- (football_grid_content_quarantines, actor 'Day Judge').
BEGIN;
SET LOCAL lock_timeout = '2s';
DELETE FROM harness.policies WHERE key IN ('days.grid-daily.judge', 'days.grid-daily.judge.acts');
COMMIT;
