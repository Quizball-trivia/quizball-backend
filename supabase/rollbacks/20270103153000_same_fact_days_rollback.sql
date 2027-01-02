-- Undo of 20270103153000. First hurt.same_fact off, then the servers go back, then this: the newer servers write both columns at every look.
BEGIN;
SET LOCAL lock_timeout = '2s';
DELETE FROM harness.policies WHERE key = 'hurt.same_fact';
ALTER TABLE harness.hurt_days DROP COLUMN IF EXISTS fact_key, DROP COLUMN IF EXISTS batch_fact;
COMMIT;
