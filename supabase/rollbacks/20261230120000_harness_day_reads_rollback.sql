-- Undoes 20261230120000_harness_day_reads.sql. First roll the server back: a newer one looks for this table every half hour.
-- Days that were made again stay as they are; scripts/remake-days.ts undo puts them back, and has to run before the server is rolled back.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';
DELETE FROM harness.policies WHERE key IN ('days.football-race.judge', 'days.codenames.judge', 'days.draft.judge', 'days.readers.stored', 'days.readers.replace', 'days.readers.per_day', 'days.readers.tries');
-- The readings before their jobs, as harness.day_judge_done locks them.
UPDATE harness.day_readings SET status = 'failed', error = 'Codenames is not read any more', finished_at = now() WHERE game IN ('codenames', 'codenames/second') AND status = 'reading';
UPDATE harness.jobs SET status = 'cancelled', finished_at = now(), error = 'Codenames is not read any more', lease_owner = NULL, lease_token = NULL, lease_until = NULL
 WHERE kind = 'day_judge' AND input->>'game' = 'codenames' AND status IN ('queued', 'running');
UPDATE harness.agents SET status = 'paused' WHERE slug = 'day-judge-second';
DROP TABLE IF EXISTS harness.day_reads;
DROP TABLE IF EXISTS harness.worker_skills;
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261230120000';
  END IF;
END $$;
COMMIT;
