-- Undo of 20270103100000. The worker may stay as it is; if it goes back too, this file comes first. The migration stays written down
-- as done: taken out of that list, the next deployment would do it again. Wanted again later: its UPDATE by hand.
BEGIN;
SET LOCAL lock_timeout = '2s';
UPDATE harness.agents
   SET alt_provider = NULL, alt_model = NULL, alt_effort = NULL, fallback_accounts = array_remove(fallback_accounts, 'codex-1'), updated_at = now()
 WHERE slug = 'feedback-reader' AND provider = 'claude' AND alt_provider = 'codex' AND alt_model = 'gpt-6.3-astra';
COMMIT;
