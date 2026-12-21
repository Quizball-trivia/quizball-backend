-- Season 3 private tables created without explicit client revocations (they rely on RLS and the default privileges
-- of the creating role). Revoked explicitly so no client role keeps a privilege RLS does not cover (e.g. TRUNCATE),
-- whoever created them. Catalog-only changes, no scan.
-- Rollback: supabase/rollback/20261211150030_season3_private_tables_revoke_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['user_game_loadouts', 'zone_item_spends', 'user_item_grants', 'user_profile_loadouts', 'store_webhook_events', 'store_chest_claims'] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated', t);
    END IF;
  END LOOP;
END $$;
