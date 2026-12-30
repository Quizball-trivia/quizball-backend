-- Undoes 20261231310000_player_words.sql. Turn the policy reports.words.on off first, then put the older server and worker up.
-- What was closed because it was not about our content stays closed, and answers that were handed to the refused-answer check
-- stay with it; what the readers said goes.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DROP FUNCTION IF EXISTS harness.claim_report_words(text, integer), harness.start_report_words_run(uuid, uuid, text, text, text, text, text, text),
  harness.report_words_done(uuid, uuid, jsonb), harness.report_words_back(uuid, uuid, text, text, timestamptz), harness.report_words_hand_over(uuid), harness.report_words_shut();
DROP TABLE IF EXISTS harness.report_words;
ALTER TABLE harness.report_items DROP COLUMN IF EXISTS words_since, DROP COLUMN IF EXISTS words_class, DROP COLUMN IF EXISTS words_answer, DROP COLUMN IF EXISTS words_language, DROP COLUMN IF EXISTS words_english;
DELETE FROM harness.policies WHERE key IN ('reports.words.on', 'reports.words.per_day');
-- Their runs stay in the books, so the agents do too.
UPDATE harness.agents SET status = 'paused' WHERE slug IN ('words-reader-claude', 'words-reader-codex');
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231310000';
  END IF;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
