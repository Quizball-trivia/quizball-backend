-- The job rule widened NOT VALID by 20261228120000: checked here without blocking writes.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_kind;
