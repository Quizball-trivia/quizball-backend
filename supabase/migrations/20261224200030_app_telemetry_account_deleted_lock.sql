-- An account deleted while a report of its player was being written kept its id there. The writer now holds this lock shared
-- for as long as it writes (accounts() in app-telemetry.store.ts); waiting for it here, the updates see what it wrote.
CREATE OR REPLACE FUNCTION public.app_telemetry_on_account_deleted()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('app-telemetry-user:' || NEW.id, 0));
  UPDATE analytics.app_sessions SET user_id = NULL WHERE user_id = NEW.id;
  UPDATE analytics.app_problems SET user_id = NULL WHERE user_id = NEW.id;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.app_telemetry_on_account_deleted() FROM PUBLIC, anon, authenticated;
