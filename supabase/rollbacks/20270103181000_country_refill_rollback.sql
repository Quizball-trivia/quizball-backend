-- Undo of 20270103181000. Switch local-content.refill.on off first. Questions that are in the game already stay there.
BEGIN;
SET LOCAL lock_timeout = '3s';
DELETE FROM harness.policies WHERE key IN ('local-content.refill.on', 'local-content.refill.day');
DROP FUNCTION harness.refill_hand_in(uuid, jsonb, text, integer);
DROP TABLE harness.refill_items;
DROP TABLE harness.refill_orders;
COMMIT;
