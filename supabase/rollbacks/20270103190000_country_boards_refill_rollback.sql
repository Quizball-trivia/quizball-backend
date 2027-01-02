-- Takes back 20270103190000. Boards already published stay; a set is taken back by retiring its release.
BEGIN;
SET LOCAL lock_timeout = '3s';
DROP TABLE IF EXISTS harness.country_board_orders, harness.country_board_days;
DELETE FROM harness.policies WHERE key IN ('local-content.boards.on', 'local-content.boards.never', 'local-content.boards.day');
COMMIT;
