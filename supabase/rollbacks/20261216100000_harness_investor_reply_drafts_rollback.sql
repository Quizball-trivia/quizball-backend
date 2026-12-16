-- Rolls back suggested replies. Replies already sent stay in harness.outreach_messages (as follow-ups, the closest
-- kind the older version knows); suggestions not sent are dropped.
DELETE FROM harness.jobs WHERE kind IN ('outreach_draft', 'outreach_send');
ALTER TABLE harness.jobs DROP CONSTRAINT IF EXISTS harness_jobs_kind;
ALTER TABLE harness.jobs
  ADD CONSTRAINT harness_jobs_kind CHECK (kind IN ('plan', 'make', 'fact_check', 'quality_judge', 'localize', 'locale_check', 'ask', 'show_check', 'game_plan', 'report', 'idea_plan', 'idea_scout', 'feedback_read', 'round_plan', 'round_write', 'round_check', 'round_localize', 'round_locale_check', 'outreach_find', 'outreach_write', 'outreach_reply', 'outreach_form'));
DROP FUNCTION IF EXISTS harness.outreach_answer_done(uuid, boolean, text, text, text);
DROP FUNCTION IF EXISTS harness.outreach_answer_begin(uuid, uuid, uuid);
DROP FUNCTION IF EXISTS harness.outreach_draft_save(uuid, uuid, uuid, text, text[], text, text, text[], boolean);
DROP FUNCTION IF EXISTS harness.outreach_drafts_due();
DROP TABLE IF EXISTS harness.outreach_drafts;
UPDATE harness.outreach_messages SET kind = 'follow_up' WHERE kind = 'answer';
ALTER TABLE harness.outreach_messages DROP CONSTRAINT IF EXISTS outreach_messages_kind_check;
ALTER TABLE harness.outreach_messages ADD CONSTRAINT outreach_messages_kind_check CHECK (kind IN ('first', 'follow_up', 'reply'));
ALTER TABLE harness.outreach_messages DROP COLUMN IF EXISTS reply_kind;
UPDATE harness.agents
   SET description = 'Reads what investors answer and sorts it: interested, a question, a no, an out-of-office or a bounce. Anyone who answered is handed to an owner; the agent never replies to a reply.'
 WHERE slug = 'investor-reply-reader';
NOTIFY pgrst, 'reload schema';
