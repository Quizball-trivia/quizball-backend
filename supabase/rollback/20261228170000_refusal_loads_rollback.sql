-- Undo of 20261228170000: only the nightly lines on the page are lost. Put the server from before first.
SET LOCAL lock_timeout = '3s';
ALTER TABLE harness.refused_checks DROP COLUMN IF EXISTS loads;
