-- The Comedian is archived (HQ, straight to prod). The owner no longer wants the daily stand-up on the HQ home
-- page: he stops writing, whatever he was writing is cancelled, and HQ stops listing him.
--
-- Nothing is deleted. His earlier sets, the team's marks, his name, notes and voice all stay as they are, so he
-- can be brought back later:
--   UPDATE harness.agents SET status = 'active', updated_at = now() WHERE slug = 'comedian';
-- and the home page shows him again once its <Comedian /> line is put back.

-- Agents get a third state. 'paused' is a switch a person flips back; 'archived' is put away: the schedule
-- skips it and HQ does not list it. The check was written inline, so it is found by what it checks.
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'harness.agents'::regclass AND contype = 'c'
       AND pg_get_constraintdef(oid) ILIKE '%status%' AND pg_get_constraintdef(oid) ILIKE '%paused%'
  LOOP
    EXECUTE format('ALTER TABLE harness.agents DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;
ALTER TABLE harness.agents
  ADD CONSTRAINT harness_agents_status CHECK (status IN ('active', 'paused', 'archived'));

UPDATE harness.agents SET status = 'archived', updated_at = now() WHERE slug = 'comedian';

-- Whatever he was in the middle of stops here. A cancelled job can no longer save a set (harness.report_written
-- only takes a running job), so a run already under way writes nothing.
UPDATE harness.jobs
   SET status = 'cancelled', error = 'The comedian was archived.', finished_at = now(), lease_owner = NULL, lease_token = NULL, lease_until = NULL
 WHERE agent_slug = 'comedian' AND status IN ('queued', 'running');
UPDATE harness.reports
   SET status = 'failed', error = 'The comedian was archived.', updated_at = now()
 WHERE agent_slug = 'comedian' AND status = 'writing';

INSERT INTO harness.events (type, level, message) VALUES ('report', 'info', 'The Stand-up Comedian was archived: no more daily sets.');
