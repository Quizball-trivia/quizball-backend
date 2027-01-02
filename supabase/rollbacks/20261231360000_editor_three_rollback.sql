-- Undoes 20261231360000. First take every right but local questions away: a server from before gives an active editor that page. The servers must be back on the version before it: then every editor has local questions again, and only those.
BEGIN;
SET LOCAL lock_timeout = '5s';
DROP TRIGGER IF EXISTS trg_goal_published ON public.goal_choreographies;
DROP FUNCTION IF EXISTS harness.note_goal_published();
DROP TABLE IF EXISTS harness.goals_published;
DROP TABLE IF EXISTS harness.editor_decisions;
ALTER TABLE harness.local_desk_editors DROP COLUMN IF EXISTS desk, DROP COLUMN IF EXISTS goals, DROP COLUMN IF EXISTS answers;
COMMIT;
