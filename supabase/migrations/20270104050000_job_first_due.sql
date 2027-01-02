-- Since when a job could have started. A job put off for an account gets a new not_before each time, so that one cannot say it.
SET LOCAL lock_timeout = '3s';

ALTER TABLE harness.jobs ADD COLUMN first_due timestamptz;

CREATE FUNCTION harness.job_first_due() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  NEW.first_due := greatest(NEW.created_at, NEW.not_before);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harness.job_first_due() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER harness_jobs_first_due BEFORE INSERT ON harness.jobs FOR EACH ROW EXECUTE FUNCTION harness.job_first_due();
