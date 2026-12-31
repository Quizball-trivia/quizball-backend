-- Undoes 20261231390300_local_questions_in_four_dailies.sql, before the rollback of 20261231390200. A server that still asks
-- goes on without: the world's set. Who had which question of the bank is told by the daily's own history too.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';
DROP FUNCTION harness.local_draw(uuid, text, integer, uuid[], boolean), harness.local_plays(uuid, text, uuid), harness.local_places(text);
DELETE FROM harness.local_desk_served s WHERE NOT EXISTS (SELECT 1 FROM harness.local_desk_questions q WHERE q.id = s.question_id);
ALTER TABLE harness.local_desk_served
  DROP COLUMN game,
  ADD CONSTRAINT local_desk_served_question_id_fkey FOREIGN KEY (question_id) REFERENCES harness.local_desk_questions (id);
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231390300';
  END IF;
END $$;
COMMIT;
