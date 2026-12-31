-- Undoes 20261231310000_player_words.sql (and its validation). Turn the policy reports.words.on off first, then put the older server and worker up.
-- What was closed because it was not about our content stays closed, and answers that were handed to the refused-answer check
-- stay with it; what the readers said goes.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DROP FUNCTION IF EXISTS harness.claim_report_words(text, integer), harness.start_report_words_run(uuid, uuid, text, text, text, text, text, text),
  harness.report_words_done(uuid, uuid, jsonb), harness.report_words_back(uuid, uuid, text, text, timestamptz), harness.report_words_hand_over(uuid), harness.report_words_fit(uuid), harness.report_words_shut(), harness.report_words_cents();
DROP TABLE IF EXISTS harness.report_words, harness.report_complaints;
ALTER TABLE harness.report_items DROP CONSTRAINT IF EXISTS report_items_out_why, DROP CONSTRAINT IF EXISTS report_items_covered, DROP COLUMN IF EXISTS words_since, DROP COLUMN IF EXISTS out_why, DROP COLUMN IF EXISTS covered_until, DROP COLUMN IF EXISTS covered_by;
ALTER TABLE public.game_reports DROP COLUMN IF EXISTS refusal_checked;
DELETE FROM harness.policies WHERE key IN ('reports.words.on', 'reports.words.per_day', 'reports.words.cents_per_day', 'reports.words.since', 'reports.words.reports_per_day');
-- Their runs stay in the books, so the agents do too.
UPDATE harness.agents SET status = 'paused' WHERE slug IN ('words-reader-claude', 'words-reader-codex');
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version IN ('20261231310000', '20261231310100');
  END IF;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
