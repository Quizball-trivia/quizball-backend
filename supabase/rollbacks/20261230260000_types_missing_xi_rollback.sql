-- Before going back to a backend that does not know the kind: it could not read these rows, not even the finished ones. They
-- are laid aside; the line-ups stay as they are, in the game or drafts, and a call no agent has begun is taken apart. The wider
-- rule of the kinds and the switch (off) stay. Forward again, once the newer backend is live:
--   INSERT INTO harness.type_drafts SELECT * FROM harness.type_drafts_aside WHERE kind = 'missing_xi' ON CONFLICT DO NOTHING;
--   DELETE FROM harness.type_drafts_aside WHERE kind = 'missing_xi';
BEGIN;
SELECT pg_advisory_xact_lock(hashtext('harness_daily_types'));
UPDATE harness.policies SET value = 'false'::jsonb WHERE key = 'types.missing_xi';
CREATE TABLE IF NOT EXISTS harness.type_drafts_aside (LIKE harness.type_drafts);
ALTER TABLE harness.type_drafts_aside ENABLE ROW LEVEL SECURITY;
WITH gone AS (UPDATE harness.jobs SET status = 'cancelled', finished_at = now(), error = 'Its kind of question was laid aside'
               WHERE status = 'queued' AND id IN (SELECT job_id FROM harness.type_drafts WHERE kind = 'missing_xi') RETURNING id)
UPDATE harness.type_drafts SET job_id = NULL, answer = NULL WHERE job_id IN (SELECT id FROM gone);
INSERT INTO harness.type_drafts_aside SELECT * FROM harness.type_drafts WHERE kind = 'missing_xi';
DELETE FROM harness.type_drafts WHERE kind = 'missing_xi';
COMMIT;
