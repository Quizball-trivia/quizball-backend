-- The rules 20261228130000 added NOT VALID: checked here without blocking writes.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_kind;
ALTER TABLE harness.jobs VALIDATE CONSTRAINT harness_jobs_target;
ALTER TABLE harness.refused_days VALIDATE CONSTRAINT refused_days_reading;
ALTER TABLE harness.refused_answers VALIDATE CONSTRAINT refused_answers_reading;
