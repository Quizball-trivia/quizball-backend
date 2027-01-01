-- When the last word about a job was written. A job put back for want of an account keeps that word until it is tried again,
-- which can be days later: HQ has to know how old it is before it believes it (harness.output.ts). A trigger, so that every
-- writer notes it, also one who writes the same words once more.
SET LOCAL lock_timeout = '5s';
ALTER TABLE harness.jobs ADD COLUMN IF NOT EXISTS error_at timestamptz;
CREATE OR REPLACE FUNCTION harness.note_job_error() RETURNS trigger LANGUAGE plpgsql SET search_path = harness, pg_temp AS $$
BEGIN
  NEW.error_at := CASE WHEN NEW.error IS NULL THEN NULL ELSE clock_timestamp() END;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION harness.note_job_error() FROM PUBLIC;
-- Those that wait now were tried within the hour, or are not believed an hour from now.
UPDATE harness.jobs SET error_at = now() WHERE status = 'queued' AND error IS NOT NULL;
CREATE OR REPLACE TRIGGER harness_job_error_at BEFORE UPDATE OF error ON harness.jobs FOR EACH ROW EXECUTE FUNCTION harness.note_job_error();
