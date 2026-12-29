-- The rule 20261230260000 added NOT VALID: checked here without blocking writes.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

DO $$
DECLARE
  rule text;
BEGIN
  SELECT conname INTO rule FROM pg_constraint WHERE conrelid = 'harness.type_drafts'::regclass AND contype = 'c' AND NOT convalidated
     AND conkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = 'harness.type_drafts'::regclass AND attname = 'kind')];
  IF rule IS NOT NULL THEN EXECUTE format('ALTER TABLE harness.type_drafts VALIDATE CONSTRAINT %I', rule); END IF;
END $$;
