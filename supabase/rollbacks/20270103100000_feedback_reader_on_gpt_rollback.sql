-- Undo of 20270103100000. The worker may stay as it is; if it goes back too, this file comes first.
BEGIN;
SET LOCAL lock_timeout = '2s';
UPDATE harness.agents
   SET alt_provider = NULL, alt_model = NULL, alt_effort = NULL, fallback_accounts = array_remove(fallback_accounts, 'codex-1'), updated_at = now()
 WHERE slug = 'feedback-reader' AND provider = 'claude' AND alt_provider = 'codex';
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20270103100000';
  END IF;
END $$;
COMMIT;
