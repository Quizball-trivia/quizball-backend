-- Undoes 20261231360000. The servers must be back on the version before it: then every editor has local questions again, and only those.
BEGIN;
SET LOCAL lock_timeout = '5s';
DROP TABLE IF EXISTS harness.editor_decisions;
ALTER TABLE harness.local_desk_editors DROP COLUMN IF EXISTS desk, DROP COLUMN IF EXISTS goals, DROP COLUMN IF EXISTS answers;
COMMIT;
