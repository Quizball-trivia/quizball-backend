-- Rolls back investor outreach. The sent emails stay in the owner's Gmail; the record of who was contacted here is
-- kept in harness.investors_kept / harness.outreach_messages_kept so nobody is written to twice if it comes back.
-- Stopped first, and the tables locked against writes until the end: nothing written after the copy is lost.
UPDATE harness.agents SET status = 'paused' WHERE slug IN ('investor-outreach', 'investor-reply-reader');
DO $$
BEGIN
  IF to_regclass('harness.investors') IS NOT NULL THEN
    -- NOWAIT: a send being begun or recorded right now makes the rollback fail at once (run it again), instead of
    -- waiting on it in an order that could deadlock and abort the send's own record.
    LOCK TABLE harness.investors, harness.outreach_messages IN EXCLUSIVE MODE NOWAIT;
  END IF;
  -- Kept whole (replaced on each rollback: the live tables already hold everything kept before, restored on apply).
  IF to_regclass('harness.investors') IS NOT NULL THEN
    DROP TABLE IF EXISTS harness.investors_kept;
    CREATE TABLE harness.investors_kept AS SELECT * FROM harness.investors;
    ALTER TABLE harness.investors_kept ENABLE ROW LEVEL SECURITY;
  END IF;
  IF to_regclass('harness.outreach_messages') IS NOT NULL THEN
    DROP TABLE IF EXISTS harness.outreach_messages_kept;
    CREATE TABLE harness.outreach_messages_kept AS SELECT * FROM harness.outreach_messages;
    ALTER TABLE harness.outreach_messages_kept ENABLE ROW LEVEL SECURITY;
  END IF;
END $$;

DELETE FROM harness.jobs WHERE kind IN ('outreach_find', 'outreach_write', 'outreach_reply', 'outreach_form');
DROP INDEX IF EXISTS harness.harness_jobs_one_live_per_investor;
DROP INDEX IF EXISTS harness.harness_jobs_one_live_outreach_find;
ALTER TABLE harness.jobs DROP CONSTRAINT IF EXISTS harness_jobs_kind, DROP CONSTRAINT IF EXISTS harness_jobs_target, DROP COLUMN IF EXISTS investor_id;
ALTER TABLE harness.jobs
  ADD CONSTRAINT harness_jobs_kind CHECK (kind IN ('plan', 'make', 'fact_check', 'quality_judge', 'localize', 'locale_check', 'ask', 'show_check', 'game_plan', 'report', 'idea_plan', 'idea_scout', 'feedback_read', 'round_plan', 'round_write', 'round_check', 'round_localize', 'round_locale_check')),
  ADD CONSTRAINT harness_jobs_target CHECK (item_id IS NOT NULL OR brief_id IS NOT NULL OR ask_id IS NOT NULL OR show_pack_id IS NOT NULL OR game_change_id IS NOT NULL OR report_id IS NOT NULL OR idea_id IS NOT NULL OR feedback_read_id IS NOT NULL OR day_round_id IS NOT NULL OR kind IN ('idea_scout', 'round_plan'));
DROP FUNCTION IF EXISTS harness.outreach_done(uuid, boolean, text, text, text);
DROP FUNCTION IF EXISTS harness.outreach_begin(uuid, uuid, text, text, text, text, text);
DROP FUNCTION IF EXISTS harness.outreach_firsts_on(date);
DROP TABLE IF EXISTS harness.outreach_messages;
DROP TABLE IF EXISTS harness.investors;
DELETE FROM harness.policies WHERE key LIKE 'investors.%';
NOTIFY pgrst, 'reload schema';
