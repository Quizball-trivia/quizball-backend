BEGIN;
SET LOCAL lock_timeout = '3s';
DROP TRIGGER harness_jobs_first_due ON harness.jobs;
DROP FUNCTION harness.job_first_due();
ALTER TABLE harness.jobs DROP COLUMN first_due;
COMMIT;
