-- Preserve referenced versions and any editorial changes to the active Classic brief.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

DO $$
DECLARE
  previous harness.contracts%ROWTYPE;
  next_version integer;
BEGIN
  SELECT * INTO previous FROM harness.contracts WHERE mode = 'classic' AND active FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF jsonb_typeof(previous.body->'locales') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Classic contract does not declare its language list';
  END IF;
  IF previous.body->'locales' ? 'it' THEN RETURN; END IF;
  SELECT max(version) + 1 INTO next_version FROM harness.contracts WHERE mode = 'classic';
  UPDATE harness.contracts SET active = false WHERE mode = 'classic' AND version = previous.version;
  INSERT INTO harness.contracts (mode, version, body)
  VALUES ('classic', next_version, jsonb_set(previous.body, '{locales}', (previous.body->'locales') || '["it"]'::jsonb));
END;
$$;
