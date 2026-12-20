-- The job rules added or widened NOT VALID by 20261221120000 and 20261221130000: checked here without blocking writes.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_kind;
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_target;
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_content_round;
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_write_request;
