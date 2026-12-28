-- The rule 20261228150000 added NOT VALID: checked here without blocking writes.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE harness.refused_days VALIDATE CONSTRAINT refused_days_readers;
