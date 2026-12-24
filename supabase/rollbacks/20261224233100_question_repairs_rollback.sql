-- Undoes 20261224233100_question_repairs.sql and 20261224233200. Repaired questions keep their new text; what they said
-- before goes with the table: copy harness.question_repairs first if it is still wanted.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DELETE FROM harness.content_rounds WHERE game = 'bank_repair';
UPDATE harness.agents SET status = 'paused' WHERE slug = 'question-repairer';
DROP FUNCTION IF EXISTS harness.content_repair_done(uuid, uuid, uuid, jsonb);
DROP TABLE IF EXISTS harness.question_repairs;
ALTER TABLE harness.jobs DROP CONSTRAINT IF EXISTS harness_jobs_content_round;
ALTER TABLE harness.jobs ADD CONSTRAINT harness_jobs_content_round CHECK ((kind = 'content_check') = (content_round_id IS NOT NULL)) NOT VALID;
-- (harness_jobs_kind keeps knowing 'content_repair': no job has it any more, and narrowing it is not needed.)
DELETE FROM supabase_migrations.schema_migrations WHERE version IN ('20261224233100', '20261224233200');
COMMIT;
